import { expect } from "chai";
import { ethers } from "hardhat";
import { Contract, Signer } from "ethers";

describe("RealEstateStrategy — Shieldify L-03: Emergency NFT Recovery Guard", function () {
  let strategy: Contract;
  let mockNFT: Contract;
  let mockMaster: Contract;
  let mockVault: Contract;
  let usdt: Contract;
  let admin: Signer;
  let user1: Signer;
  let adminAddr: string;
  let vaultAddr: string;

  async function deployFixture() {
    const signers = await ethers.getSigners();
    admin = signers[0];
    user1 = signers[1];
    adminAddr = await admin.getAddress();

    const MockERC20 = await ethers.getContractFactory("MockUSDT");
    usdt = await MockERC20.deploy();
    await usdt.waitForDeployment();

    const MockVault = await ethers.getContractFactory("MockVaultForStrategy");
    mockVault = await MockVault.deploy();
    await mockVault.waitForDeployment();
    vaultAddr = await mockVault.getAddress();

    const MockNFT = await ethers.getContractFactory("MockPortfolioNFTForStrategy");
    mockNFT = await MockNFT.deploy();
    await mockNFT.waitForDeployment();

    const MockMaster = await ethers.getContractFactory("MockPortfolioMasterForStrategy");
    mockMaster = await MockMaster.deploy(await usdt.getAddress());
    await mockMaster.waitForDeployment();

    // Deploy strategy harness (exposes addNftForTesting)
    const Strategy = await ethers.getContractFactory("RealEstateStrategyHarness");
    strategy = await Strategy.deploy(
      await usdt.getAddress(),
      await mockNFT.getAddress(),
      await mockMaster.getAddress(),
      vaultAddr,
      adminAddr,
    );
    await strategy.waitForDeployment();
  }

  beforeEach(async function () {
    await deployFixture();
  });

  // Helper: mint NFT to strategy and track it
  async function mintAndTrackNft(invested: bigint): Promise<bigint> {
    const strategyAddr = await strategy.getAddress();
    const tokenId = await mockNFT.mintUnsafe.staticCall(strategyAddr);
    await mockNFT.mintUnsafe(strategyAddr);
    await strategy.connect(admin).addNftForTesting(tokenId);
    await mockNFT.setPosition(tokenId, {
      amountInvested: invested,
      amountOwed: 0n,
      totalClaimed: 0n,
      yieldCapBps: 4000n,
      propertyId: 1,
      trancheType: 0,
    });
    return tokenId;
  }

  // ═══════════════════════════════════════════════════════════
  // emergencyTransferNft — active position guard
  // ═══════════════════════════════════════════════════════════

  it("emergencyTransferNft reverts for active tracked NFT", async function () {
    const tokenId = await mintAndTrackNft(ethers.parseUnits("50000", 18));
    expect(await strategy.isHeldNft(tokenId)).to.be.true;

    await expect(
      strategy.connect(admin).emergencyTransferNft(tokenId, adminAddr)
    ).to.be.revertedWithCustomError(strategy, "CannotRecoverActivePosition")
      .withArgs(tokenId);
  });

  it("emergencyTransferNft succeeds for non-tracked NFT", async function () {
    const strategyAddr = await strategy.getAddress();
    // Mint NFT to strategy but do NOT track it
    const tokenId = await mockNFT.mintUnsafe.staticCall(strategyAddr);
    await mockNFT.mintUnsafe(strategyAddr);

    expect(await strategy.isHeldNft(tokenId)).to.be.false;

    await expect(
      strategy.connect(admin).emergencyTransferNft(tokenId, adminAddr)
    ).to.not.be.reverted;

    // NFT transferred to admin
    expect(await mockNFT.ownerOf(tokenId)).to.equal(adminAddr);
  });

  // ═══════════════════════════════════════════════════════════
  // emergencyRecoverNft — active position guard
  // ═══════════════════════════════════════════════════════════

  it("emergencyRecoverNft reverts for active tracked portfolio NFT", async function () {
    const tokenId = await mintAndTrackNft(ethers.parseUnits("50000", 18));
    const nftAddr = await mockNFT.getAddress();

    await expect(
      strategy.connect(admin).emergencyRecoverNft(nftAddr, tokenId, adminAddr)
    ).to.be.revertedWithCustomError(strategy, "CannotRecoverActivePosition")
      .withArgs(tokenId);
  });

  it("emergencyRecoverNft succeeds for non-portfolio NFT contract", async function () {
    // Deploy a separate "random" NFT and send it to strategy
    const RandomNFT = await ethers.getContractFactory("MockPortfolioNFTForStrategy");
    const randomNFT = await RandomNFT.deploy();
    await randomNFT.waitForDeployment();

    const strategyAddr = await strategy.getAddress();
    const tokenId = await randomNFT.mintUnsafe.staticCall(strategyAddr);
    await randomNFT.mintUnsafe(strategyAddr);

    await expect(
      strategy.connect(admin).emergencyRecoverNft(await randomNFT.getAddress(), tokenId, adminAddr)
    ).to.not.be.reverted;

    expect(await randomNFT.ownerOf(tokenId)).to.equal(adminAddr);
  });

  it("emergencyRecoverNft succeeds for non-tracked portfolio NFT", async function () {
    const strategyAddr = await strategy.getAddress();
    const nftAddr = await mockNFT.getAddress();

    // Mint portfolio NFT but don't track it
    const tokenId = await mockNFT.mintUnsafe.staticCall(strategyAddr);
    await mockNFT.mintUnsafe(strategyAddr);

    expect(await strategy.isHeldNft(tokenId)).to.be.false;

    await expect(
      strategy.connect(admin).emergencyRecoverNft(nftAddr, tokenId, adminAddr)
    ).to.not.be.reverted;

    expect(await mockNFT.ownerOf(tokenId)).to.equal(adminAddr);
  });
});
