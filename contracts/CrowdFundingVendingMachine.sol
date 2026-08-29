// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title CrowdFundingVendingMachine
 * @notice A decentralized crowdfunding and presale vending machine for upcoming products
 *         (NFTs, ERC20 allocations, physical items, perks, etc.).
 * @dev Allows creators to launch presale campaigns with customizable funding targets, unit prices,
 *      supplies, and deadlines. Backers support campaigns with ETH. Upon reaching the funding goal,
 *      backers can redeem product allotments and creators can withdraw proceeds. If a campaign fails
 *      or is cancelled, backers can claim full refunds.
 */
contract CrowdFundingVendingMachine is ReentrancyGuard {
    /// @notice Lifecycle states for crowdfunding campaigns
    enum CampaignState {
        Active,      // Campaign is ongoing and accepting contributions
        Successful,  // Funding goal reached or exceeded
        Failed,      // Deadline reached without meeting the funding goal
        Cancelled    // Cancelled by creator before goal attainment
    }

    /// @notice Campaign storage structure
    struct Campaign {
        address creator;        // Creator / Company address managing the campaign
        string productURI;      // Metadata URI detailing product specs and details
        uint256 goal;           // Total funding goal in wei required for success
        uint256 price;          // Unit price in wei per product / slot
        uint256 deadline;       // Timestamp when the campaign closes
        uint256 supply;         // Maximum available supply of products / slots
        uint256 sold;           // Total units supported / reserved
        uint256 pledged;        // Total wei contributed to the campaign
        bool fundsClaimed;      // Whether the creator has claimed the raised funds
        bool cancelled;         // Whether the campaign was cancelled by creator
    }

    /// @notice Counter for auto-incrementing campaign IDs
    uint256 public campaignCount;

    /// @notice Internal mapping of campaignId to Campaign data
    mapping(uint256 => Campaign) private _campaigns;

    /// @notice Number of units backed by a supporter for a given campaign
    mapping(uint256 => mapping(address => uint256)) public supportedQuantity;

    /// @notice Total ETH (in wei) contributed by a supporter for a given campaign
    mapping(uint256 => mapping(address => uint256)) public supportedAmount;

    /// @notice Number of units redeemed by a supporter for a given campaign
    mapping(uint256 => mapping(address => uint256)) public redeemedQuantity;

    // --- Events ---

    event CampaignCreated(
        uint256 indexed campaignId,
        address indexed creator,
        uint256 goal,
        uint256 price,
        uint256 deadline,
        uint256 supply,
        string productURI
    );

    event CampaignSupported(
        uint256 indexed campaignId,
        address indexed supporter,
        uint256 quantity,
        uint256 amount
    );

    event ProductRedeemed(
        uint256 indexed campaignId,
        address indexed supporter,
        uint256 quantity
    );

    event FundsClaimed(
        uint256 indexed campaignId,
        address indexed creator,
        uint256 amount
    );

    event Refunded(
        uint256 indexed campaignId,
        address indexed supporter,
        uint256 amount
    );

    event CampaignCancelled(uint256 indexed campaignId);

    // --- Errors ---

    error InvalidGoal();
    error InvalidPrice();
    error InvalidDuration();
    error InvalidSupply();
    error CampaignNotFound();
    error NotCampaignCreator();
    error CampaignNotActive();
    error CampaignNotSuccessful();
    error CampaignNotFailedOrCancelled();
    error CampaignAlreadyCancelled();
    error SoldOut();
    error WrongPaymentAmount();
    error ZeroQuantity();
    error NothingToRedeem();
    error NothingToRefund();
    error FundsAlreadyClaimed();
    error TransferFailed();

    /**
     * @notice Creates a new crowdfunding campaign for an upcoming product.
     * @param productURI Metadata URI containing details, specs, or assets for the product.
     * @param goal Funding target in wei needed for campaign success.
     * @param price Unit price in wei per product.
     * @param duration Duration of the campaign in seconds from block.timestamp.
     * @param supply Total maximum quantity of product units available for presale.
     * @return campaignId Unique identifier of the newly created campaign.
     */
    function createCrowdCampaign(
        string calldata productURI,
        uint256 goal,
        uint256 price,
        uint256 duration,
        uint256 supply
    ) external returns (uint256 campaignId) {
        if (goal == 0) revert InvalidGoal();
        if (price == 0) revert InvalidPrice();
        if (duration == 0) revert InvalidDuration();
        if (supply == 0) revert InvalidSupply();

        campaignId = ++campaignCount;
        uint256 deadline = block.timestamp + duration;

        _campaigns[campaignId] = Campaign({
            creator: msg.sender,
            productURI: productURI,
            goal: goal,
            price: price,
            deadline: deadline,
            supply: supply,
            sold: 0,
            pledged: 0,
            fundsClaimed: false,
            cancelled: false
        });

        emit CampaignCreated(
            campaignId,
            msg.sender,
            goal,
            price,
            deadline,
            supply,
            productURI
        );
    }

    /**
     * @notice Supports an active crowdfunding campaign by reserving a specific quantity of products.
     * @param campaignId Unique identifier of the campaign.
     * @param quantity Number of product units to purchase/reserve.
     */
    function supportCampaign(uint256 campaignId, uint256 quantity)
        external
        payable
        nonReentrant
    {
        if (quantity == 0) revert ZeroQuantity();
        Campaign storage c = _getExistingCampaign(campaignId);

        CampaignState state = stateOf(campaignId);
        if (state != CampaignState.Active && state != CampaignState.Successful) {
            revert CampaignNotActive();
        }

        if (block.timestamp >= c.deadline) {
            revert CampaignNotActive();
        }

        if (c.sold + quantity > c.supply) {
            revert SoldOut();
        }

        uint256 requiredAmount = c.price * quantity;
        if (msg.value != requiredAmount) {
            revert WrongPaymentAmount();
        }

        c.sold += quantity;
        c.pledged += msg.value;
        supportedQuantity[campaignId][msg.sender] += quantity;
        supportedAmount[campaignId][msg.sender] += msg.value;

        emit CampaignSupported(campaignId, msg.sender, quantity, msg.value);
    }

    /**
     * @notice Redeems product units after the campaign has successfully reached its funding goal.
     * @param campaignId Unique identifier of the campaign.
     * @param quantity Number of product units to redeem.
     */
    function redeemProduct(uint256 campaignId, uint256 quantity)
        external
        nonReentrant
    {
        if (quantity == 0) revert ZeroQuantity();
        _getExistingCampaign(campaignId);

        if (stateOf(campaignId) != CampaignState.Successful) {
            revert CampaignNotSuccessful();
        }

        uint256 supported = supportedQuantity[campaignId][msg.sender];
        uint256 redeemed = redeemedQuantity[campaignId][msg.sender];
        uint256 available = supported - redeemed;

        if (quantity > available) {
            revert NothingToRedeem();
        }

        redeemedQuantity[campaignId][msg.sender] = redeemed + quantity;

        emit ProductRedeemed(campaignId, msg.sender, quantity);
    }

    /**
     * @notice Allows the campaign creator to claim pledged ETH once the funding goal is achieved.
     * @param campaignId Unique identifier of the campaign.
     */
    function claimFunds(uint256 campaignId) external nonReentrant {
        Campaign storage c = _getExistingCampaign(campaignId);

        if (msg.sender != c.creator) {
            revert NotCampaignCreator();
        }

        if (stateOf(campaignId) != CampaignState.Successful) {
            revert CampaignNotSuccessful();
        }

        if (c.fundsClaimed) {
            revert FundsAlreadyClaimed();
        }

        c.fundsClaimed = true;
        uint256 amount = c.pledged;

        (bool success, ) = payable(c.creator).call{value: amount}("");
        if (!success) {
            revert TransferFailed();
        }

        emit FundsClaimed(campaignId, c.creator, amount);
    }

    /**
     * @notice Allows the creator to cancel a campaign before funds are claimed.
     * @param campaignId Unique identifier of the campaign.
     */
    function cancelCampaign(uint256 campaignId) external {
        Campaign storage c = _getExistingCampaign(campaignId);

        if (msg.sender != c.creator) {
            revert NotCampaignCreator();
        }

        if (c.cancelled) {
            revert CampaignAlreadyCancelled();
        }

        if (c.fundsClaimed) {
            revert FundsAlreadyClaimed();
        }

        c.cancelled = true;

        emit CampaignCancelled(campaignId);
    }

    /**
     * @notice Supporter withdrawal of pledged funds if the campaign failed or was cancelled.
     * @param campaignId Unique identifier of the campaign.
     */
    function refund(uint256 campaignId) external nonReentrant {
        _getExistingCampaign(campaignId);

        CampaignState state = stateOf(campaignId);
        if (state != CampaignState.Failed && state != CampaignState.Cancelled) {
            revert CampaignNotFailedOrCancelled();
        }

        uint256 amount = supportedAmount[campaignId][msg.sender];
        if (amount == 0) {
            revert NothingToRefund();
        }

        supportedAmount[campaignId][msg.sender] = 0;
        supportedQuantity[campaignId][msg.sender] = 0;

        (bool success, ) = payable(msg.sender).call{value: amount}("");
        if (!success) {
            revert TransferFailed();
        }

        emit Refunded(campaignId, msg.sender, amount);
    }

    /**
     * @notice Computes and returns the current state of a campaign.
     * @param campaignId Unique identifier of the campaign.
     * @return state Current CampaignState.
     */
    function stateOf(uint256 campaignId) public view returns (CampaignState) {
        Campaign storage c = _getExistingCampaign(campaignId);

        if (c.cancelled) {
            return CampaignState.Cancelled;
        }

        if (c.pledged >= c.goal) {
            return CampaignState.Successful;
        }

        if (block.timestamp >= c.deadline) {
            return CampaignState.Failed;
        }

        return CampaignState.Active;
    }

    /**
     * @notice Fetches full campaign information and computed state.
     * @param campaignId Unique identifier of the campaign.
     * @return campaign The campaign struct.
     * @return state Current CampaignState.
     */
    function getCampaign(uint256 campaignId)
        external
        view
        returns (Campaign memory campaign, CampaignState state)
    {
        campaign = _getExistingCampaign(campaignId);
        state = stateOf(campaignId);
    }

    /**
     * @notice Fetches contributor positions and redeemable balances.
     * @param campaignId Unique identifier of the campaign.
     * @param supporter Supporter address.
     * @return quantity Total units backed.
     * @return amount Total wei contributed.
     * @return redeemed Units already redeemed.
     * @return redeemable Units available for redemption.
     */
    function getSupporterInfo(uint256 campaignId, address supporter)
        external
        view
        returns (
            uint256 quantity,
            uint256 amount,
            uint256 redeemed,
            uint256 redeemable
        )
    {
        _getExistingCampaign(campaignId);
        quantity = supportedQuantity[campaignId][supporter];
        amount = supportedAmount[campaignId][supporter];
        redeemed = redeemedQuantity[campaignId][supporter];
        redeemable = quantity > redeemed ? quantity - redeemed : 0;
    }

    /**
     * @dev Internal helper to fetch and validate campaign existence.
     */
    function _getExistingCampaign(uint256 campaignId)
        internal
        view
        returns (Campaign storage)
    {
        if (campaignId == 0 || campaignId > campaignCount) {
            revert CampaignNotFound();
        }
        return _campaigns[campaignId];
    }
}
