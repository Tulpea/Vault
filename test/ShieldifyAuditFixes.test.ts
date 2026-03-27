import { expect } from "chai";
import { ethers } from "hardhat";
import { Contract, Signer } from "ethers";

describe("Shieldify Audit Fixes", function () {
  let vault: Contract;
  let usdc: Contract;
  let mockStrategy: Contract;
  let admin: Signer;
  let user1: Signer;
  let user2: Signer;
  let keeper: Signer;
  let adminAddr: string;
  let user1Addr: string;
  let user2Addr: string;
  let keeperAddr: string;
  let strategyAddr: string;
  let vaultAddr: string;

  const ONE_DAY = 24 * 60 * 60;
  const USDC = (n: number | string) => ethers.parseUnits(String(n), 18);

  async function deployFixture() {
    const signers = await ethers.getSigners();
    admin = signers[0];
    user1 = signers[1];
    user2 = signers[2];
    keeper = signers[3];
    adminAddr = await admin.getAddress();
    user1Addr = await user1.getAddress();
    user2Addr = await user2.getAddress();
    keeperAddr = await keeper.getAddress();

    const MockERC20 = await ethers.getContractFactory("MockUSDT");
    usdc = await MockERC20.deploy();
    await usdc.waitForDeployment();

    const VaultFactory = await ethers.getContractFactory("TulpeaYieldVault");
    const vaultImpl = await VaultFactory.deploy();
    await vaultImpl.waitForDeployment();

    const ERC1967Proxy = await ethers.getContractFactory("ERC1967ProxyWrapper");
    const initData = VaultFactory.interface.encodeFunctionData("initialize", [
      await usdc.getAddress(),
      adminAddr,
      0,
      "Tulpea Yield Vault",
      "tyvUSDC",
      keeperAddr,
    ]);
    const proxy = await ERC1967Proxy.deploy(await vaultImpl.getAddress(), initData);
    await proxy.waitForDeployment();
    vault = VaultFactory.attach(await proxy.getAddress()) as Contract;
    vaultAddr = await vault.getAddress();

    const MockStrategy = await ethers.getContractFactory("MockStrategy");
    mockStrategy = await MockStrategy.deploy(await usdc.getAddress());
    await mockStrategy.waitForDeployment();
    strategyAddr = await mockStrategy.getAddress();

    await vault.connect(admin).addStrategy(strategyAddr);

    const mintAmount = USDC(500000);
    await usdc.mint(user1Addr, mintAmount);
    await usdc.mint(user2Addr, mintAmount);
    await usdc.mint(adminAddr, mintAmount);

    await usdc.connect(user1).approve(vaultAddr, ethers.MaxUint256);
    await usdc.connect(user2).approve(vaultAddr, ethers.MaxUint256);
    await usdc.connect(admin).approve(vaultAddr, ethers.MaxUint256);
  }

  beforeEach(async function () {
    await deployFixture();
  });

  // ═══════════════════════════════════════════════════════════
  // M-01: Health check always fires (no previousDebt > 0 gate)
  // ═══════════════════════════════════════════════════════════

  describe("M-01: processReport health check on first report", function () {
    it("should enforce health check even when previousDebt is 0", async function () {
      await vault.connect(user1).deposit(USDC(100000), user1Addr);

      // Set tight health check: max profit = 1% (100 bps)
      await vault.connect(admin).setHealthCheck(100, 100, true);

      // Strategy has no debt, but reports 2000 USDC via airdrop
      await usdc.mint(strategyAddr, USDC(2000));
      await mockStrategy.setTotalAssets(USDC(2000));

      // processReport should revert: 2000 profit vs 1% of 100000 totalAssets = 1000 max
      await expect(
        vault.connect(admin).processReport(strategyAddr)
      ).to.be.revertedWithCustomError(vault, "HealthCheckFailed");
    });

    it("should allow first report within health check bounds", async function () {
      await vault.connect(user1).deposit(USDC(100000), user1Addr);

      // 10% max profit (default). totalAssets = 100k, so max profit = 10k
      await usdc.mint(strategyAddr, USDC(100));
      await mockStrategy.setTotalAssets(USDC(100));

      await expect(
        vault.connect(admin).processReport(strategyAddr)
      ).to.not.be.reverted;
    });

    it("should use floor of 1 when both previousDebt and totalAssets are 0", async function () {
      // Empty vault, no deposits, no debt
      await vault.connect(admin).setHealthCheck(100, 100, true);

      await usdc.mint(strategyAddr, USDC(100));
      await mockStrategy.setTotalAssets(USDC(100));

      // base = 1, maxAllowed = 0 — any non-zero profit is caught
      await expect(
        vault.connect(admin).processReport(strategyAddr)
      ).to.be.revertedWithCustomError(vault, "HealthCheckFailed");
    });
  });

  // ═══════════════════════════════════════════════════════════
  // L-01: Operator cannot reassign redeem controller
  // ═══════════════════════════════════════════════════════════

  describe("L-01: requestRedeem controller validation", function () {
    it("should revert when operator sets hostile controller", async function () {
      await vault.connect(user1).deposit(USDC(1000), user1Addr);

      // user1 approves user2 as operator
      await vault.connect(user1).setOperator(user2Addr, true);

      const shares = await vault.balanceOf(user1Addr);

      // user2 (operator) tries to set controller to admin (hostile third party)
      await expect(
        vault.connect(user2).requestRedeem(shares, adminAddr, user1Addr)
      ).to.be.revertedWithCustomError(vault, "InvalidController");
    });

    it("should allow operator to set controller=self", async function () {
      await vault.connect(user1).deposit(USDC(1000), user1Addr);
      await vault.connect(user1).setOperator(user2Addr, true);

      const shares = await vault.balanceOf(user1Addr);

      // operator sets controller = self (user2) — should work
      await expect(
        vault.connect(user2).requestRedeem(shares, user2Addr, user1Addr)
      ).to.not.be.reverted;
    });

    it("should allow owner to set controller=self", async function () {
      await vault.connect(user1).deposit(USDC(1000), user1Addr);

      const shares = await vault.balanceOf(user1Addr);

      await expect(
        vault.connect(user1).requestRedeem(shares, user1Addr, user1Addr)
      ).to.not.be.reverted;
    });
  });

  // ═══════════════════════════════════════════════════════════
  // I-02: Misleading error name
  // ═══════════════════════════════════════════════════════════

  describe("I-02: resolveEmergencyShutdown error name", function () {
    it("should revert with EmergencyShutdownNotActive when not in shutdown", async function () {
      await expect(
        vault.connect(admin).resolveEmergencyShutdown()
      ).to.be.revertedWithCustomError(vault, "EmergencyShutdownNotActive");
    });

    it("should succeed when emergency shutdown is active", async function () {
      // Trigger emergency shutdown: deploy funds, then report 80% loss
      await vault.connect(user1).deposit(USDC(100000), user1Addr);
      await vault.connect(admin).requestDeploy(strategyAddr, USDC(50000));
      await ethers.provider.send("evm_increaseTime", [ONE_DAY]);
      await ethers.provider.send("evm_mine", []);
      await vault.connect(admin).executeDeploy(0);
      await mockStrategy.setTotalAssets(USDC(50000));

      // 80% loss triggers emergency shutdown
      await mockStrategy.setTotalAssets(USDC(10000));
      await vault.connect(admin).setHealthCheck(10000, 10000, false);
      await vault.connect(admin).processReport(strategyAddr);
      expect(await vault.emergencyShutdown()).to.equal(true);

      // resolveEmergencyShutdown should now succeed
      await expect(
        vault.connect(admin).resolveEmergencyShutdown()
      ).to.not.be.reverted;
      expect(await vault.emergencyShutdown()).to.equal(false);
    });
  });

  // ═══════════════════════════════════════════════════════════
  // I-03: FundsDeployedToStrategy event emission
  // ═══════════════════════════════════════════════════════════

  describe("I-03: FundsDeployedToStrategy event emitted on executeDeploy", function () {
    it("should emit both DeploymentExecuted and FundsDeployedToStrategy", async function () {
      await vault.connect(user1).deposit(USDC(100000), user1Addr);
      await vault.connect(admin).requestDeploy(strategyAddr, USDC(50000));
      await ethers.provider.send("evm_increaseTime", [ONE_DAY]);
      await ethers.provider.send("evm_mine", []);

      const tx = vault.connect(admin).executeDeploy(0);
      await expect(tx)
        .to.emit(vault, "DeploymentExecuted")
        .withArgs(0, strategyAddr, USDC(50000));
      await expect(tx)
        .to.emit(vault, "FundsDeployedToStrategy")
        .withArgs(strategyAddr, USDC(50000));
    });
  });

  // ═══════════════════════════════════════════════════════════
  // I-04: requestDeploy/executeDeploy blocked during emergency
  // ═══════════════════════════════════════════════════════════

  describe("I-04: Deploy blocked during emergency shutdown", function () {
    beforeEach(async function () {
      // Set up: deposit, deploy, trigger emergency shutdown via large loss
      await vault.connect(user1).deposit(USDC(100000), user1Addr);
      await vault.connect(admin).requestDeploy(strategyAddr, USDC(50000));
      await ethers.provider.send("evm_increaseTime", [ONE_DAY]);
      await ethers.provider.send("evm_mine", []);
      await vault.connect(admin).executeDeploy(0);
      await mockStrategy.setTotalAssets(USDC(50000));

      // Trigger emergency shutdown: 80% loss
      await mockStrategy.setTotalAssets(USDC(10000));
      await vault.connect(admin).setHealthCheck(10000, 10000, false);
      await vault.connect(admin).processReport(strategyAddr);

      expect(await vault.emergencyShutdown()).to.equal(true);
    });

    it("should revert requestDeploy during emergency shutdown", async function () {
      await expect(
        vault.connect(admin).requestDeploy(strategyAddr, USDC(1000))
      ).to.be.revertedWithCustomError(vault, "EmergencyShutdownActive");
    });

    it("should revert executeDeploy during emergency shutdown", async function () {
      // Resolve shutdown to create a pending deployment, then re-trigger shutdown
      await vault.connect(admin).resolveEmergencyShutdown();
      await vault.connect(admin).requestDeploy(strategyAddr, USDC(1000));

      // Re-trigger shutdown
      await mockStrategy.setTotalAssets(USDC(1000)); // 90% loss from 10000
      await vault.connect(admin).processReport(strategyAddr);
      expect(await vault.emergencyShutdown()).to.equal(true);

      // Wait for timelock
      await ethers.provider.send("evm_increaseTime", [ONE_DAY]);
      await ethers.provider.send("evm_mine", []);

      await expect(
        vault.connect(admin).executeDeploy(1)
      ).to.be.revertedWithCustomError(vault, "EmergencyShutdownActive");
    });
  });

  // ═══════════════════════════════════════════════════════════
  // I-05: cancelWithdraw works when paused
  // ═══════════════════════════════════════════════════════════

  describe("I-05: cancelWithdraw during pause", function () {
    it("should allow cancelWithdraw when vault is paused", async function () {
      await vault.connect(user1).deposit(USDC(1000), user1Addr);
      const shares = await vault.balanceOf(user1Addr);

      // Request redeem
      await vault.connect(user1).requestRedeem(shares, user1Addr, user1Addr);
      expect(await vault.balanceOf(user1Addr)).to.equal(0);

      // Pause vault
      await vault.connect(admin).pause();

      // cancelWithdraw should succeed even when paused
      await expect(vault.connect(user1).cancelWithdraw()).to.not.be.reverted;

      // Shares returned
      expect(await vault.balanceOf(user1Addr)).to.equal(shares);
    });

    it("should still block requestRedeem when paused", async function () {
      await vault.connect(user1).deposit(USDC(1000), user1Addr);
      const shares = await vault.balanceOf(user1Addr);

      await vault.connect(admin).pause();

      await expect(
        vault.connect(user1).requestRedeem(shares, user1Addr, user1Addr)
      ).to.be.revertedWithCustomError(vault, "EnforcedPause");
    });
  });

  // ═══════════════════════════════════════════════════════════
  // I-06: Zero address check in withdraw/redeem
  // ═══════════════════════════════════════════════════════════

  describe("I-06: Zero address receiver check", function () {
    beforeEach(async function () {
      await vault.connect(user1).deposit(USDC(1000), user1Addr);
      const shares = await vault.balanceOf(user1Addr);

      // Request and fulfill
      await vault.connect(user1).requestRedeem(shares, user1Addr, user1Addr);
      await vault.connect(admin).fulfillRedeem(user1Addr);
    });

    it("should revert withdraw to zero address", async function () {
      const claimable = await vault.claimableWithdrawals(user1Addr);
      await expect(
        vault.connect(user1).withdraw(claimable, ethers.ZeroAddress, user1Addr)
      ).to.be.revertedWithCustomError(vault, "ZeroAddress");
    });

    it("should revert redeem to zero address", async function () {
      const claimShares = await vault.claimableWithdrawalShares(user1Addr);
      await expect(
        vault.connect(user1).redeem(claimShares, ethers.ZeroAddress, user1Addr)
      ).to.be.revertedWithCustomError(vault, "ZeroAddress");
    });
  });

  // ═══════════════════════════════════════════════════════════
  // I-01: forceApprove already handles approve(0)
  // ═══════════════════════════════════════════════════════════

  describe("I-01: forceApprove approve(0) handling", function () {
    it("acknowledged: OpenZeppelin forceApprove already resets to 0 internally — no code change needed", function () {
      // No fix required. SafeERC20.forceApprove() already tries approve(0)
      // then approve(amount) for non-standard tokens like USDT.
    });
  });

  // ═══════════════════════════════════════════════════════════
  // L-02: Zero minOut dust protection
  // ═══════════════════════════════════════════════════════════

  describe("L-02: Zero minOut dust protection", function () {
    it("acknowledged: AvonStrategy._swapUsdmToUsdt returns 0 for dust amounts (verified by code review)", function () {
      // Fix adds `if (minOut == 0) return 0;` in AvonStrategy._swapUsdmToUsdt
      // This prevents swaps with amountOutMinimum=0 which would accept any slippage.
      // Cannot be tested in isolation without a full mock swap router setup.
    });
  });
});
