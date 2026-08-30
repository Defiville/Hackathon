const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

describe("CrowdFundingVendingMachine", function () {
  const productURI = "ipfs://QmDefivilleHackathonVendingMachineProduct1";
  const goal = ethers.parseEther("5"); // 5 ETH goal
  const price = ethers.parseEther("1"); // 1 ETH per unit
  const duration = 7 * 24 * 60 * 60; // 7 days
  const supply = 10; // 10 units max

  let machine;
  let creator, supporter1, supporter2, supporter3, nonSupporter;

  beforeEach(async function () {
    [creator, supporter1, supporter2, supporter3, nonSupporter] = await ethers.getSigners();
    const Factory = await ethers.getContractFactory("CrowdFundingVendingMachine");
    machine = await Factory.deploy();
    await machine.waitForDeployment();
  });

  describe("Campaign Creation", function () {
    it("should successfully create a campaign with correct parameters and emit CampaignCreated", async function () {
      const tx = await machine
        .connect(creator)
        .createCrowdCampaign(productURI, goal, price, duration, supply);

      const block = await ethers.provider.getBlock(tx.blockNumber);
      const expectedDeadline = block.timestamp + duration;

      await expect(tx)
        .to.emit(machine, "CampaignCreated")
        .withArgs(1, creator.address, goal, price, expectedDeadline, supply, productURI);

      expect(await machine.campaignCount()).to.equal(1);

      const [campaign, state] = await machine.getCampaign(1);
      expect(campaign.creator).to.equal(creator.address);
      expect(campaign.productURI).to.equal(productURI);
      expect(campaign.goal).to.equal(goal);
      expect(campaign.price).to.equal(price);
      expect(campaign.deadline).to.equal(expectedDeadline);
      expect(campaign.supply).to.equal(supply);
      expect(campaign.sold).to.equal(0);
      expect(campaign.pledged).to.equal(0);
      expect(campaign.fundsClaimed).to.equal(false);
      expect(campaign.cancelled).to.equal(false);
      expect(state).to.equal(0); // CampaignState.Active
    });

    it("should revert if goal is 0", async function () {
      await expect(
        machine.connect(creator).createCrowdCampaign(productURI, 0, price, duration, supply)
      ).to.be.revertedWithCustomError(machine, "InvalidGoal");
    });

    it("should revert if price is 0", async function () {
      await expect(
        machine.connect(creator).createCrowdCampaign(productURI, goal, 0, duration, supply)
      ).to.be.revertedWithCustomError(machine, "InvalidPrice");
    });

    it("should revert if duration is 0", async function () {
      await expect(
        machine.connect(creator).createCrowdCampaign(productURI, goal, price, 0, supply)
      ).to.be.revertedWithCustomError(machine, "InvalidDuration");
    });

    it("should revert if supply is 0", async function () {
      await expect(
        machine.connect(creator).createCrowdCampaign(productURI, goal, price, duration, 0)
      ).to.be.revertedWithCustomError(machine, "InvalidSupply");
    });
  });

  describe("Campaign Support", function () {
    let campaignId;

    beforeEach(async function () {
      const tx = await machine
        .connect(creator)
        .createCrowdCampaign(productURI, goal, price, duration, supply);
      await tx.wait();
      campaignId = 1n;
    });

    it("should accept valid support, track supporter quantity/amount, and emit CampaignSupported", async function () {
      const quantity = 2n;
      const payment = price * quantity;

      const tx = await machine.connect(supporter1).supportCampaign(campaignId, quantity, {
        value: payment,
      });

      await expect(tx)
        .to.emit(machine, "CampaignSupported")
        .withArgs(campaignId, supporter1.address, quantity, payment);

      expect(await machine.supportedQuantity(campaignId, supporter1.address)).to.equal(quantity);
      expect(await machine.supportedAmount(campaignId, supporter1.address)).to.equal(payment);

      const [campaign, state] = await machine.getCampaign(campaignId);
      expect(campaign.sold).to.equal(quantity);
      expect(campaign.pledged).to.equal(payment);
      expect(state).to.equal(0); // Still Active (2 ETH < 5 ETH goal)
    });

    it("should transition to Successful state once goal is reached", async function () {
      // supporter1 buys 3 units (3 ETH)
      await machine.connect(supporter1).supportCampaign(campaignId, 3, {
        value: price * 3n,
      });
      expect(await machine.stateOf(campaignId)).to.equal(0); // Active

      // supporter2 buys 2 units (2 ETH) -> total 5 ETH == goal
      await machine.connect(supporter2).supportCampaign(campaignId, 2, {
        value: price * 2n,
      });
      expect(await machine.stateOf(campaignId)).to.equal(1); // Successful
    });

    it("should allow support beyond the goal up to max supply", async function () {
      // 5 units meet goal, 3 more units take it to 8 units (8 ETH <= 10 max supply)
      await machine.connect(supporter1).supportCampaign(campaignId, 5, {
        value: price * 5n,
      });
      expect(await machine.stateOf(campaignId)).to.equal(1);

      await machine.connect(supporter2).supportCampaign(campaignId, 3, {
        value: price * 3n,
      });
      const [campaign] = await machine.getCampaign(campaignId);
      expect(campaign.sold).to.equal(8);
      expect(campaign.pledged).to.equal(ethers.parseEther("8"));
    });

    it("should revert if campaign does not exist", async function () {
      await expect(
        machine.connect(supporter1).supportCampaign(999, 1, { value: price })
      ).to.be.revertedWithCustomError(machine, "CampaignNotFound");
    });

    it("should revert if quantity is 0", async function () {
      await expect(
        machine.connect(supporter1).supportCampaign(campaignId, 0, { value: 0 })
      ).to.be.revertedWithCustomError(machine, "ZeroQuantity");
    });

    it("should revert if payment does not match price * quantity", async function () {
      await expect(
        machine.connect(supporter1).supportCampaign(campaignId, 2, { value: price }) // Paid 1 ETH for 2
      ).to.be.revertedWithCustomError(machine, "WrongPaymentAmount");

      await expect(
        machine.connect(supporter1).supportCampaign(campaignId, 1, { value: price * 2n }) // Paid 2 ETH for 1
      ).to.be.revertedWithCustomError(machine, "WrongPaymentAmount");
    });

    it("should revert if requested quantity exceeds available supply", async function () {
      // Buy 9 units
      await machine.connect(supporter1).supportCampaign(campaignId, 9, {
        value: price * 9n,
      });

      // Try to buy 2 units (9 + 2 = 11 > 10)
      await expect(
        machine.connect(supporter2).supportCampaign(campaignId, 2, {
          value: price * 2n,
        })
      ).to.be.revertedWithCustomError(machine, "SoldOut");
    });

    it("should revert if campaign deadline has passed", async function () {
      await time.increase(duration + 1);

      await expect(
        machine.connect(supporter1).supportCampaign(campaignId, 1, { value: price })
      ).to.be.revertedWithCustomError(machine, "CampaignNotActive");
    });

    it("should revert if campaign is cancelled", async function () {
      await machine.connect(creator).cancelCampaign(campaignId);

      await expect(
        machine.connect(supporter1).supportCampaign(campaignId, 1, { value: price })
      ).to.be.revertedWithCustomError(machine, "CampaignNotActive");
    });
  });

  describe("Product Redemption", function () {
    let campaignId;

    beforeEach(async function () {
      const tx = await machine
        .connect(creator)
        .createCrowdCampaign(productURI, goal, price, duration, supply);
      await tx.wait();
      campaignId = 1n;

      // Fund to success: supporter1 backs 3, supporter2 backs 2 (total 5 ETH >= 5 ETH goal)
      await machine.connect(supporter1).supportCampaign(campaignId, 3, { value: price * 3n });
      await machine.connect(supporter2).supportCampaign(campaignId, 2, { value: price * 2n });
    });

    it("should allow partial and full redemptions after successful campaign", async function () {
      // Partial redemption of 1 unit
      const tx1 = await machine.connect(supporter1).redeemProduct(campaignId, 1);
      await expect(tx1)
        .to.emit(machine, "ProductRedeemed")
        .withArgs(campaignId, supporter1.address, 1);

      expect(await machine.redeemedQuantity(campaignId, supporter1.address)).to.equal(1);

      let info = await machine.getSupporterInfo(campaignId, supporter1.address);
      expect(info.quantity).to.equal(3);
      expect(info.amount).to.equal(price * 3n);
      expect(info.redeemed).to.equal(1);
      expect(info.redeemable).to.equal(2);

      // Remaining redemption of 2 units
      const tx2 = await machine.connect(supporter1).redeemProduct(campaignId, 2);
      await expect(tx2)
        .to.emit(machine, "ProductRedeemed")
        .withArgs(campaignId, supporter1.address, 2);

      expect(await machine.redeemedQuantity(campaignId, supporter1.address)).to.equal(3);

      info = await machine.getSupporterInfo(campaignId, supporter1.address);
      expect(info.redeemed).to.equal(3);
      expect(info.redeemable).to.equal(0);
    });

    it("should revert if redeeming 0 quantity", async function () {
      await expect(
        machine.connect(supporter1).redeemProduct(campaignId, 0)
      ).to.be.revertedWithCustomError(machine, "ZeroQuantity");
    });

    it("should revert if trying to redeem more than supported/available", async function () {
      await expect(
        machine.connect(supporter1).redeemProduct(campaignId, 4) // only supported 3
      ).to.be.revertedWithCustomError(machine, "NothingToRedeem");
    });

    it("should revert if non-supporter tries to redeem", async function () {
      await expect(
        machine.connect(nonSupporter).redeemProduct(campaignId, 1)
      ).to.be.revertedWithCustomError(machine, "NothingToRedeem");
    });

    it("should revert if campaign has not reached its goal", async function () {
      // Create another underfunded campaign
      const tx2 = await machine
        .connect(creator)
        .createCrowdCampaign(productURI, goal, price, duration, supply);
      await tx2.wait();
      const underfundedId = 2n;

      await machine.connect(supporter1).supportCampaign(underfundedId, 1, { value: price });

      await expect(
        machine.connect(supporter1).redeemProduct(underfundedId, 1)
      ).to.be.revertedWithCustomError(machine, "CampaignNotSuccessful");
    });
  });

  describe("Creator Fund Claiming", function () {
    let campaignId;

    beforeEach(async function () {
      const tx = await machine
        .connect(creator)
        .createCrowdCampaign(productURI, goal, price, duration, supply);
      await tx.wait();
      campaignId = 1n;

      await machine.connect(supporter1).supportCampaign(campaignId, 3, { value: price * 3n });
      await machine.connect(supporter2).supportCampaign(campaignId, 3, { value: price * 3n });
      // Total pledged: 6 ETH (>= 5 ETH goal)
    });

    it("should allow creator to claim raised funds upon success", async function () {
      const totalPledged = price * 6n;

      await expect(machine.connect(creator).claimFunds(campaignId))
        .to.emit(machine, "FundsClaimed")
        .withArgs(campaignId, creator.address, totalPledged);

      // Re-run check on ether balance with another funded campaign
      const tx2 = await machine
        .connect(creator)
        .createCrowdCampaign(productURI, goal, price, duration, supply);
      await tx2.wait();
      const campaign2Id = 2n;
      await machine.connect(supporter1).supportCampaign(campaign2Id, 5, { value: price * 5n });

      await expect(machine.connect(creator).claimFunds(campaign2Id))
        .to.changeEtherBalances([machine, creator], [-ethers.parseEther("5"), ethers.parseEther("5")]);

      const [campaign] = await machine.getCampaign(campaignId);
      expect(campaign.fundsClaimed).to.equal(true);
    });

    it("should revert if non-creator tries to claim funds", async function () {
      await expect(
        machine.connect(supporter1).claimFunds(campaignId)
      ).to.be.revertedWithCustomError(machine, "NotCampaignCreator");
    });

    it("should revert if funds are claimed more than once", async function () {
      await machine.connect(creator).claimFunds(campaignId);

      await expect(
        machine.connect(creator).claimFunds(campaignId)
      ).to.be.revertedWithCustomError(machine, "FundsAlreadyClaimed");
    });

    it("should revert if campaign goal is not met", async function () {
      const tx2 = await machine
        .connect(creator)
        .createCrowdCampaign(productURI, goal, price, duration, supply);
      await tx2.wait();
      const underfundedId = 2n;

      await machine.connect(supporter1).supportCampaign(underfundedId, 2, { value: price * 2n });

      await expect(
        machine.connect(creator).claimFunds(underfundedId)
      ).to.be.revertedWithCustomError(machine, "CampaignNotSuccessful");
    });
  });

  describe("Campaign Cancellation and Refunds", function () {
    let campaignId;

    beforeEach(async function () {
      const tx = await machine
        .connect(creator)
        .createCrowdCampaign(productURI, goal, price, duration, supply);
      await tx.wait();
      campaignId = 1n;

      await machine.connect(supporter1).supportCampaign(campaignId, 2, { value: price * 2n });
    });

    it("should allow creator to cancel campaign and let supporters get full refund", async function () {
      const tx = await machine.connect(creator).cancelCampaign(campaignId);
      await expect(tx).to.emit(machine, "CampaignCancelled").withArgs(campaignId);

      expect(await machine.stateOf(campaignId)).to.equal(3); // CampaignState.Cancelled

      const refundAmount = price * 2n;
      await expect(machine.connect(supporter1).refund(campaignId))
        .to.changeEtherBalances([machine, supporter1], [-refundAmount, refundAmount]);

      expect(await machine.supportedAmount(campaignId, supporter1.address)).to.equal(0);
      expect(await machine.supportedQuantity(campaignId, supporter1.address)).to.equal(0);
    });

    it("should revert cancel if caller is not creator", async function () {
      await expect(
        machine.connect(supporter1).cancelCampaign(campaignId)
      ).to.be.revertedWithCustomError(machine, "NotCampaignCreator");
    });

    it("should revert cancel if already cancelled", async function () {
      await machine.connect(creator).cancelCampaign(campaignId);

      await expect(
        machine.connect(creator).cancelCampaign(campaignId)
      ).to.be.revertedWithCustomError(machine, "CampaignAlreadyCancelled");
    });
  });

  describe("Campaign Expiration and Failed Refunds", function () {
    let campaignId;

    beforeEach(async function () {
      const tx = await machine
        .connect(creator)
        .createCrowdCampaign(productURI, goal, price, duration, supply);
      await tx.wait();
      campaignId = 1n;

      await machine.connect(supporter1).supportCampaign(campaignId, 2, { value: price * 2n });
    });

    it("should allow refunds if deadline passes without reaching goal (Failed)", async function () {
      // Advance time past deadline
      await time.increase(duration + 1);

      expect(await machine.stateOf(campaignId)).to.equal(2); // CampaignState.Failed

      const refundAmount = price * 2n;
      await expect(machine.connect(supporter1).refund(campaignId))
        .to.changeEtherBalances([machine, supporter1], [-refundAmount, refundAmount]);
    });

    it("should revert refund if campaign is still Active", async function () {
      await expect(
        machine.connect(supporter1).refund(campaignId)
      ).to.be.revertedWithCustomError(machine, "CampaignNotFailedOrCancelled");
    });

    it("should revert refund if campaign is Successful", async function () {
      await machine.connect(supporter2).supportCampaign(campaignId, 3, { value: price * 3n });
      expect(await machine.stateOf(campaignId)).to.equal(1); // Successful

      await time.increase(duration + 1);

      await expect(
        machine.connect(supporter1).refund(campaignId)
      ).to.be.revertedWithCustomError(machine, "CampaignNotFailedOrCancelled");
    });

    it("should revert refund if user has 0 pledged balance", async function () {
      await time.increase(duration + 1);

      await expect(
        machine.connect(nonSupporter).refund(campaignId)
      ).to.be.revertedWithCustomError(machine, "NothingToRefund");
    });

    it("should revert refund if already refunded", async function () {
      await time.increase(duration + 1);

      await machine.connect(supporter1).refund(campaignId);

      await expect(
        machine.connect(supporter1).refund(campaignId)
      ).to.be.revertedWithCustomError(machine, "NothingToRefund");
    });
  });

  describe("Multi-Campaign Management & Isolation", function () {
    it("should maintain complete state isolation between multiple concurrent campaigns", async function () {
      // Create campaign 1 (10 ETH goal, 1 ETH price)
      await machine
        .connect(creator)
        .createCrowdCampaign("ipfs://camp1", ethers.parseEther("10"), ethers.parseEther("1"), duration, 20);

      // Create campaign 2 (2 ETH goal, 0.5 ETH price)
      await machine
        .connect(supporter3)
        .createCrowdCampaign("ipfs://camp2", ethers.parseEther("2"), ethers.parseEther("0.5"), duration, 10);

      expect(await machine.campaignCount()).to.equal(2);

      // Support campaign 1
      await machine.connect(supporter1).supportCampaign(1, 4, { value: ethers.parseEther("4") });

      // Support campaign 2 to success
      await machine.connect(supporter2).supportCampaign(2, 4, { value: ethers.parseEther("2") });

      expect(await machine.stateOf(1)).to.equal(0); // Active
      expect(await machine.stateOf(2)).to.equal(1); // Successful

      // Supporter 2 can redeem from campaign 2
      await expect(machine.connect(supporter2).redeemProduct(2, 4))
        .to.emit(machine, "ProductRedeemed")
        .withArgs(2, supporter2.address, 4);

      // Supporter 1 cannot redeem from campaign 1 (not successful)
      await expect(
        machine.connect(supporter1).redeemProduct(1, 1)
      ).to.be.revertedWithCustomError(machine, "CampaignNotSuccessful");

      // Supporter 3 claims campaign 2 funds
      await expect(machine.connect(supporter3).claimFunds(2))
        .to.changeEtherBalances([machine, supporter3], [-ethers.parseEther("2"), ethers.parseEther("2")]);
    });
  });
});
