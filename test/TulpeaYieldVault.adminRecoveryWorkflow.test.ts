import { expect } from "chai";
import { ethers } from "hardhat";
import { Contract, Signer } from "ethers";

describe("TulpeaYieldVault — Admin Recovery Workflow (HealthCheckFailed)", function () {
  let vault: Contract;
  let usdc: Contract;
  let mockStrategy: Contract;
  let admin: Signer;
  let user1: Signer;
  let adminAddr: string;
  let user1Addr: string;
  let strategyAddr: string;

  const ONE_DAY = 24 * 60 * 60;
  const DEPLOYED = ethers.parseUnits("50000", 18);

  async function deployFixture() {
    const signers = await ethers.getSigners();
    admin = signers[0];
    user1 = signers[1];
    adminAddr = await admin.getAddress();
    user1Addr = await user1.getAddress();

    const MockERC20 = await ethers.getContractFactory("MockUSDT");
    usdc = await MockERC20.deploy();
    await usdc.waitForDeployment();

    const VaultFactory = await ethers.getContractFactory("TulpeaYieldVault");
    const vaultImpl = await VaultFactory.deploy();
    await vaultImpl.waitForDeployment();

    const ERC1967Proxy = await ethers.getContractFactory("ERC1967ProxyWrapper");
    const initData = VaultFactory.interface.encodeFunctionData("initialize", [
      await usdc.getAddress(), adminAddr, 0, "Tulpea Yield Vault", "tyvUSDC", ethers.ZeroAddress,
    ]);
    const proxy = await ERC1967Proxy.deploy(await vaultImpl.getAddress(), initData);
    await proxy.waitForDeployment();
    vault = VaultFactory.attach(await proxy.getAddress()) as Contract;

    const MockStrategy = await ethers.getContractFactory("MockStrategy");
    mockStrategy = await MockStrategy.deploy(await usdc.getAddress());
    await mockStrategy.waitForDeployment();
    strategyAddr = await mockStrategy.getAddress();

    await vault.connect(admin).addStrategy(strategyAddr);

    const mintAmount = ethers.parseUnits("200000", 18);
    await usdc.mint(user1Addr, mintAmount);
    await usdc.mint(adminAddr, mintAmount);

    const vaultAddr = await vault.getAddress();
    await usdc.connect(user1).approve(vaultAddr, ethers.MaxUint256);
    await usdc.connect(admin).approve(vaultAddr, ethers.MaxUint256);

    // Deposit and deploy to strategy
    await vault.connect(user1).deposit(ethers.parseUnits("100000", 18), user1Addr);
    await vault.connect(admin).requestDeploy(strategyAddr, DEPLOYED);
    await ethers.provider.send("evm_increaseTime", [ONE_DAY]);
    await ethers.provider.send("evm_mine", []);
    await vault.connect(admin).executeDeploy(0);

    await mockStrategy.setTotalAssets(DEPLOYED);
  }

  beforeEach(async function () {
    await deployFixture();
  });

  // ═══════════════════════════════════════════════════════════
  // WORKFLOW 1: Minor loss (depeg, rounding) — no pause needed
  // ═══════════════════════════════════════════════════════════

  it("minor loss: setHealthCheck → processReport → re-tighten", async function () {
    // Strategy loses 3% (1500 out of 50000) — exceeds default 1% threshold
    const lossAmount = ethers.parseUnits("1500", 18);
    const afterLoss = DEPLOYED - lossAmount;
    await mockStrategy.setTotalAssets(afterLoss);

    // Step 1: processReport reverts with HealthCheckFailed
    await expect(vault.processReport(strategyAddr))
      .to.be.revertedWithCustomError(vault, "HealthCheckFailed");

    // Share price unchanged — loss not recognized yet
    const priceBefore = await vault.convertToAssets(ethers.parseUnits("1", 18));

    // Step 2: Admin raises maxLossBps to 500 (5%) to cover the 3% loss
    await vault.connect(admin).setHealthCheck(10000, 500, true);

    // Step 3: processReport succeeds — loss recognized
    await expect(vault.processReport(strategyAddr))
      .to.emit(vault, "StrategyReported")
      .withArgs(strategyAddr, 0, lossAmount, afterLoss);

    // Share price dropped
    const priceAfter = await vault.convertToAssets(ethers.parseUnits("1", 18));
    expect(priceAfter).to.be.lt(priceBefore);

    // No emergency shutdown (3% < 50%)
    expect(await vault.emergencyShutdown()).to.equal(false);

    // Step 4: Re-tighten bounds back to 1%
    await vault.connect(admin).setHealthCheck(10000, 100, true);

    // Verify bounds are back
    expect(await vault.maxLossReportBps()).to.equal(100n);
  });

  // ═══════════════════════════════════════════════════════════
  // WORKFLOW 2: Serious loss — pause, investigate, recover
  // ═══════════════════════════════════════════════════════════

  it("serious loss: pause → setHealthCheck → processReport → withdrawFromStrategy → removeStrategy → unpause", async function () {
    // Strategy loses 40% (20000 out of 50000) — serious but below 50% shutdown
    const lossAmount = ethers.parseUnits("20000", 18);
    const afterLoss = DEPLOYED - lossAmount;
    await mockStrategy.setTotalAssets(afterLoss);

    // processReport reverts
    await expect(vault.processReport(strategyAddr))
      .to.be.revertedWithCustomError(vault, "HealthCheckFailed");

    // Step 1: Admin pauses vault — blocks deposits and new requestRedeem
    await vault.connect(admin).pause();

    // Verify deposits are blocked (paused → maxDeposit returns 0 → ERC4626 reverts)
    await expect(vault.connect(user1).deposit(ethers.parseUnits("1000", 18), user1Addr))
      .to.be.reverted;

    // Step 2: setHealthCheck to allow the loss through
    await vault.connect(admin).setHealthCheck(10000, 5000, true);

    // Step 3: processReport works while paused — loss recognized
    await expect(vault.processReport(strategyAddr))
      .to.emit(vault, "StrategyReported");

    // No emergency shutdown (40% < 50%)
    expect(await vault.emergencyShutdown()).to.equal(false);

    // Step 4: Withdraw remaining funds from strategy
    // Mock strategy needs actual tokens to send back
    await usdc.mint(strategyAddr, afterLoss);
    await vault.connect(admin).withdrawFromStrategy(strategyAddr, afterLoss);

    // Step 5: Remove strategy (currentDebt is now 0)
    const config = await vault.strategies(strategyAddr);
    expect(config.currentDebt).to.equal(0n);
    await vault.connect(admin).removeStrategy(strategyAddr);

    // Step 6: Re-tighten and unpause
    await vault.connect(admin).setHealthCheck(10000, 100, true);
    await vault.connect(admin).unpause();

    // Vault operational again
    await expect(vault.connect(user1).deposit(ethers.parseUnits("1000", 18), user1Addr))
      .to.not.be.reverted;
  });

  // ═══════════════════════════════════════════════════════════
  // WORKFLOW 3: Catastrophic loss (≥50%) — emergency shutdown
  // ═══════════════════════════════════════════════════════════

  it("catastrophic loss: pause → setHealthCheck → processReport triggers emergency shutdown → resolve", async function () {
    // Strategy loses 60% (30000 out of 50000) — triggers emergency shutdown
    const lossAmount = ethers.parseUnits("30000", 18);
    const afterLoss = DEPLOYED - lossAmount;
    await mockStrategy.setTotalAssets(afterLoss);

    // processReport reverts — health check blocks it
    await expect(vault.processReport(strategyAddr))
      .to.be.revertedWithCustomError(vault, "HealthCheckFailed");

    // Emergency shutdown NOT triggered yet (health check reverted before reaching L612)
    expect(await vault.emergencyShutdown()).to.equal(false);

    // Step 1: Admin pauses vault
    await vault.connect(admin).pause();

    // Step 2: Widen health check to allow loss through
    await vault.connect(admin).setHealthCheck(10000, 10000, true);

    // Step 3: processReport succeeds — loss recognized AND emergency shutdown triggers
    await expect(vault.processReport(strategyAddr))
      .to.emit(vault, "EmergencyShutdownTriggered")
      .withArgs(strategyAddr, lossAmount, DEPLOYED);

    expect(await vault.emergencyShutdown()).to.equal(true);

    // Step 4: Withdraw remaining from strategy
    await usdc.mint(strategyAddr, afterLoss);
    await vault.connect(admin).withdrawFromStrategy(strategyAddr, afterLoss);

    // Step 5: Remove strategy
    await vault.connect(admin).removeStrategy(strategyAddr);

    // Step 6: Resolve emergency shutdown + re-tighten + unpause
    await vault.connect(admin).resolveEmergencyShutdown();
    await vault.connect(admin).setHealthCheck(10000, 100, true);
    await vault.connect(admin).unpause();

    // Vault fully operational again
    expect(await vault.emergencyShutdown()).to.equal(false);
    await expect(vault.connect(user1).deposit(ethers.parseUnits("1000", 18), user1Addr))
      .to.not.be.reverted;
  });

  // ═══════════════════════════════════════════════════════════
  // EDGE CASE: processReport works while paused
  // ═══════════════════════════════════════════════════════════

  it("processReport and withdrawFromStrategy work while vault is paused", async function () {
    const lossAmount = ethers.parseUnits("5000", 18);
    const afterLoss = DEPLOYED - lossAmount;
    await mockStrategy.setTotalAssets(afterLoss);

    await vault.connect(admin).pause();
    await vault.connect(admin).setHealthCheck(10000, 5000, true);

    // Both work while paused
    await expect(vault.processReport(strategyAddr)).to.not.be.reverted;

    await usdc.mint(strategyAddr, afterLoss);
    await expect(vault.connect(admin).withdrawFromStrategy(strategyAddr, afterLoss)).to.not.be.reverted;
  });

  // ═══════════════════════════════════════════════════════════
  // EDGE CASE: cannot removeStrategy with outstanding debt
  // ═══════════════════════════════════════════════════════════

  it("removeStrategy reverts if strategy still has debt", async function () {
    const afterLoss = ethers.parseUnits("40000", 18);
    await mockStrategy.setTotalAssets(afterLoss);

    await vault.connect(admin).setHealthCheck(10000, 5000, true);
    await vault.processReport(strategyAddr);

    // Strategy still has 40000 debt — removeStrategy should fail
    const config = await vault.strategies(strategyAddr);
    expect(config.currentDebt).to.be.gt(0n);

    await expect(vault.connect(admin).removeStrategy(strategyAddr))
      .to.be.revertedWithCustomError(vault, "StrategyHasDebt");
  });

  // ═══════════════════════════════════════════════════════════
  // EDGE CASE: requestRedeem blocked while paused
  // ═══════════════════════════════════════════════════════════

  it("requestRedeem is blocked while vault is paused", async function () {
    await vault.connect(admin).pause();

    const shares = await vault.balanceOf(user1Addr);
    await expect(vault.connect(user1).requestRedeem(shares, user1Addr, user1Addr))
      .to.be.revertedWithCustomError(vault, "EnforcedPause");
  });
});
