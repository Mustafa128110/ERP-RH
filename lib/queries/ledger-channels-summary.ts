import "server-only";
import {sql,type SQL} from "drizzle-orm";
import {db} from "@/lib/db";
export type LedgerChannelBalance={channelId:string;name:string;balance:number};
export async function ledgerChannelSummary(entryScope:SQL|undefined,indexScope:SQL|undefined){
 return [...await db.execute<{contactId:string;companyId:string;displayName:string;company:string;_revision:string;channels:LedgerChannelBalance[];payable:number;receivable:number}>(sql`
 WITH totals AS (
  SELECT d.contact_id,d.company_id,d.sale_type AS channel_id,sum(coalesce(ledger_entries.debit,0)-coalesce(ledger_entries.credit,0)) AS balance
  FROM ledger_entries JOIN documents d ON d.id=ledger_entries.document_id JOIN document_types dt ON dt.id=d.document_type_id
  LEFT JOIN bank_accounts b ON b.id=d.bank_account_id LEFT JOIN cash_accounts ca ON ca.id=d.cash_account_id
  WHERE d.contact_id IS NOT NULL AND ${entryScope??sql`false`} AND
   CASE WHEN dt.code NOT IN ('PAYMENT_MADE','PAYMENT_RECEIVED') THEN true
    WHEN d.bank_account_id IS NOT NULL THEN b.company_id IS NULL OR b.company_id=d.company_id
    WHEN d.cash_account_id IS NOT NULL THEN ca.company_id=d.company_id
    ELSE EXISTS(SELECT 1 FROM cheque_register q WHERE q.document_id=d.id AND q.company_id=d.company_id) END
  GROUP BY d.contact_id,d.company_id,d.sale_type
 ), selected AS (
  SELECT contact_id,company_id,channel_id FROM contact_ledgers WHERE is_active AND ${indexScope??sql`false`}
  UNION SELECT contact_id,company_id,channel_id FROM totals
 )
 SELECT c.id AS "contactId",s.company_id AS "companyId",c.display_name AS "displayName",coalesce(co.short_name,co.name) AS company,c.xmin::text AS "_revision",
  jsonb_agg(jsonb_build_object('channelId',s.channel_id,'name',sc.name,'balance',coalesce(t.balance,0)::float8) ORDER BY sc.name,s.channel_id) AS channels,
  sum(greatest(-coalesce(t.balance,0),0))::float8 AS payable,sum(greatest(coalesce(t.balance,0),0))::float8 AS receivable
 FROM selected s JOIN contacts c ON c.id=s.contact_id JOIN companies co ON co.id=s.company_id JOIN sales_channels sc ON sc.id=s.channel_id
 LEFT JOIN totals t ON t.contact_id=s.contact_id AND t.company_id=s.company_id AND t.channel_id=s.channel_id
 WHERE lower(btrim(c.display_name))<>'counter' OR t.contact_id IS NOT NULL
 GROUP BY c.id,c.xmin::text,s.company_id,co.short_name,co.name ORDER BY c.display_name`)];
}
