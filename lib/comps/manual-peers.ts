/**
 * Hand-picked comp sets (comp_sets.method = 'manual'), used when the AI peer picker can't run (AI off or over budget).
 * Peers are direct competitors in the same industry vertical, limited to U.S.-listed 10-K filers
 * (v1 can't price foreign filers, so e.g. Samsung and TSMC are left out). Most comparable first.
 * Every ticker was checked against EDGAR on 2026-10-26: in the SEC ticker list, files 10-K/10-Q.
 */
export interface PeerPick {
  ticker: string;
  /** Short display name (EDGAR names are often all caps). */
  name: string;
  /** One line on why this company is a competitor. */
  rationale: string;
  /** The business line this peer stands in for (AI picks only). */
  line?: string;
  /** Other lines the AI also named this peer for. It's listed once, so those lines point back to it. */
  alsoLines?: string[];
}

export const MANUAL_PEER_SETS: Readonly<Record<string, readonly PeerPick[]>> = {
  AAPL: [
    { ticker: "MSFT", name: "Microsoft", rationale: "Competes in PCs and tablets (Windows, Surface), productivity software, and cloud services." },
    { ticker: "GOOGL", name: "Alphabet", rationale: "Android and Pixel compete with iPhone, alongside a rival app store, browser, and services ecosystem." },
    { ticker: "DELL", name: "Dell Technologies", rationale: "Major PC maker competing with the Mac in consumer and business computers." },
    { ticker: "HPQ", name: "HP Inc.", rationale: "PC and printer maker competing with the Mac and iPad." },
    { ticker: "AMZN", name: "Amazon", rationale: "Competes in devices (Kindle, Echo, Fire), streaming video and music, and digital services." },
  ],
  NVDA: [
    { ticker: "AMD", name: "AMD", rationale: "Direct rival in data-center GPUs and accelerators, gaming GPUs, and CPUs." },
    { ticker: "AVGO", name: "Broadcom", rationale: "Custom AI accelerators (ASICs) and data-center networking chips competing for AI spend." },
    { ticker: "INTC", name: "Intel", rationale: "Data-center and PC processors plus AI accelerators competing for compute budgets." },
    { ticker: "QCOM", name: "Qualcomm", rationale: "Mobile and edge-AI chips, expanding into PC and data-center processors." },
    { ticker: "MRVL", name: "Marvell Technology", rationale: "Custom AI silicon and data-center networking and interconnect chips." },
  ],
  GPRE: [
    { ticker: "REX", name: "REX American Resources", rationale: "U.S. ethanol producer; the closest pure-play peer." },
    { ticker: "ALTO", name: "Alto Ingredients", rationale: "Ethanol and specialty-alcohol producer serving fuel and ingredient markets." },
    { ticker: "ADM", name: "Archer-Daniels-Midland", rationale: "Large corn processor competing in ethanol, distillers grains, and corn oil." },
    { ticker: "DAR", name: "Darling Ingredients", rationale: "Renewable fuels and feedstocks (Diamond Green Diesel) and animal-feed ingredients." },
    { ticker: "GEVO", name: "Gevo", rationale: "Renewable-fuels developer targeting low-carbon ethanol, sustainable aviation fuel, and RNG." },
  ],
  SPCX: [
    { ticker: "RKLB", name: "Rocket Lab", rationale: "Orbital launch provider and satellite maker; the closest public launch competitor." },
    { ticker: "ASTS", name: "AST SpaceMobile", rationale: "Building a space-based cellular broadband network that competes with Starlink direct-to-cell." },
    { ticker: "IRDM", name: "Iridium Communications", rationale: "Satellite voice and data network operator competing in satellite connectivity." },
    { ticker: "VSAT", name: "Viasat", rationale: "Satellite broadband and in-flight connectivity provider competing with Starlink." },
    { ticker: "LMT", name: "Lockheed Martin", rationale: "Defense and space prime that co-owns launch provider ULA and competes for national-security space work." },
  ],
  JPM: [
    { ticker: "BAC", name: "Bank of America", rationale: "Closest U.S. peer across consumer, commercial, and investment banking." },
    { ticker: "C", name: "Citigroup", rationale: "Global money-center bank with large markets and treasury-services businesses." },
    { ticker: "WFC", name: "Wells Fargo", rationale: "Large U.S. consumer and commercial bank." },
    { ticker: "GS", name: "Goldman Sachs", rationale: "Investment banking and markets leader competing with JPM's corporate and investment bank." },
    { ticker: "MS", name: "Morgan Stanley", rationale: "Investment bank and wealth manager competing in markets, advisory, and wealth management." },
  ],
};
