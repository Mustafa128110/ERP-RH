import { CONTRACTS } from "./contracts";

// Keep static operation contracts separate from permission-scoped live data.
export function publicCapabilities(message: string, intent = ""): string {
  const subjects: Record<string, RegExp> = {
    accounts: /bank|cash account|cheque|account/i, contacts: /contact|customer|supplier/i,
    products: /product|item|catalog|rate|price/i, purchases: /purchas|supplier bill/i,
    sales: /sale|invoice/i, quotations: /quot|estimate/i, returns: /return|refund/i,
    ledger: /ledger|opening|balance/i, "ledger-channels": /ledger/i,
    "stock-transfers": /stock transfer|move stock/i, "stock-adjustments": /adjust|write.off|stock count/i,
    "stock-conversions": /convert|conversion|manufactur/i, transfers: /transfer money|cash transfer|bank transfer/i,
    "unit-conversions": /unit|conversion|carton|dozen/i, units: /unit|carton|dozen/i,
    taxes: /tax/i, settings: /setting/i, roles: /role|permission/i,
    brands: /brand/i, categories: /categor/i, locations: /location|warehouse/i,
    expenses: /expense/i, payments: /payment|paid|receive/i, "market-purchases": /market/i,
    companies: /company/i,
  };
  const modules = Object.entries(subjects).filter(([, pattern]) => pattern.test(message)).map(([module]) => module);
  if (intent && CONTRACTS[intent]) modules.push(intent.split(".")[0]);
  const contracts = Object.fromEntries(Object.entries(CONTRACTS).filter(([name]) => modules.includes(name.split(".")[0])));
  // The router can discover another module on demand. Shipping all 169
  // signatures on every ordinary message made the first answer needlessly slow.
  return JSON.stringify({ modules: Object.keys(subjects), relevantContracts: contracts });
}
