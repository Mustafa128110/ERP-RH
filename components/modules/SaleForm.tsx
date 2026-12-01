"use client";

import { useActionState, useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createSale, updateSale, deleteSale, getCustomerOutstanding } from "@/lib/client-actions/sales";
import type { SettlementType } from "@/lib/actions/settlement";
import { gridCellInputClass as cellInput, gridHeadingClass as thClass, gridCellClass as tdClass, fieldClass, labelClass, labelTextClass, errorTextClass, successTextClass, confirmNoticeClass, TRANSPORT_ERROR_MESSAGE } from "@/components/ui/form-styles";
import { ComboBox } from "@/components/ui/ComboBox";
import { DateField } from "@/components/ui/DateField";
import { gridKeyDown, gridSelectionProps } from "@/components/ui/grid-keys";
import { money, resolveAdjustment, round1, todayISO } from "@/lib/format";
import { DEFAULT_SALE_TYPE, entryChannel, type SaleType } from "@/lib/sale-constants";
import { ChannelField, useChannels } from "@/components/layout/ChannelProvider";
import { useTableColumnLayout } from "@/components/ui/useTableColumnLayout";
import type { ColumnDef, Row } from "@/lib/table";
import { inCompany } from "@/lib/contact-scope";
import { clearDraft } from "@/lib/draft";
import { useClientUserId } from "@/lib/client-user";
import { DraftBanner, useDraft } from "@/components/ui/useDraft";
import { calculateTax } from "@/lib/tax-calculation";
import { multiplierToBase, priceBetweenUnits, unitIdsForProduct, type UnitConversionOption } from "@/lib/unit-conversion";


const sectionTitleClass = "text-sm font-semibold text-navy-800";

type Option = { id: string; name: string };
type ScopedOption = Option & { companyId: string };
// `rate` is what the item last cost landed — purchase price plus its share of
// that delivery's shipping, discount and tax, from the rate_list view —
// prefilled into the
// reference column. `salesRate` is its selling price, the price it last went out
// at, which prefills what it's being sold for now.
type ItemOption = ScopedOption & { rate: string | null; salesRate: string | null; baseUnitId: string | null; taxable: boolean };
type TaxOption = { id: string; name: string; rate: string };
// Rates support precision beyond 2 decimal places when saving and editing.
const rate1 = (v: string | null | undefined) => (v != null && v !== "" && Number.isFinite(Number(v)) ? String(Number(v)) : "");
import {defaultChannelPaidMode,type PaidMode,type SalePaymentPart} from "@/lib/sale-payments";
type Line = {
  itemId: string;
  // Text shown in the item combobox — the picked product's name, or a new one
  // typed in (created on save if it doesn't match a catalog item).
  itemText: string;
  locationId: string;
  unitId: string;
  // Same idea for the unit combobox.
  unitText: string;
  quantity: string;
  // Cost per unit — prefilled from the item's rate list price and editable, which
  // is the only way a product first seen on a sale line gets a rate at all.
  // Submitted as the line's unit_cost; never part of the sale total, which uses
  // unitPrice (what it sold for).
  listPrice: string;
  unitPrice: string;
  marketPurchase: boolean;
};

const emptyLine = (): Line => ({
  itemId: "",
  itemText: "",
  locationId: "",
  unitId: "",
  unitText: "",
  quantity: "",
  listPrice: "",
  unitPrice: "",
  marketPurchase: false,
});

// A walk-in is the normal sale: rung up against the Counter contact, paid then
// and there in cash from the drawer. Matched by name rather than id, same as the
// Royal Hardware company default below — these are rows the shop maintains. A
// company without them just starts blank (and a typed customer name is created
// on save anyway).
const DEFAULT_CUSTOMER = "Counter";
const DEFAULT_CASH_ACCOUNT = "Cash on Hand";

// One draft per form, not per sale: there is only ever one sale being typed.
// The user id is appended at the call site (sale:<uid>) so a shared browser
// never offers one user's half-typed sale to another.
const SALE_DRAFT_KEY = "sale";

// createSale returns the new id, updateSale doesn't — one shape covers both so
// the wrapped action has a single return type. `needsConfirmation` is the third
// answer: not saved, not broken, waiting for a yes (see confirmNoticeClass).
type SaleActionState = { error?: string; success?: boolean; id?: string; needsConfirmation?: boolean; queued?: boolean; isPayment?: boolean } | undefined;


export type SaleDefaults = {
  _revision: string;
  companyId: string;
  contactId: string | null;
  documentDate: string;
  discountTotal: string;
  taxTotal: string;
  taxId?: string | null;
  shippingTotal: string;
  isPaid: boolean;
  paidAmount: string;
  salePaidMode?: string|null;
  paymentParts?: SalePaymentPart[];
  bankAccountId: string | null;
  cashAccountId: string | null;
  chequeId: string | null;
  settlementType: SettlementType | null;
  saleType: SaleType;
  // Server lines carry ids, not combobox text; unit_cost is what the rate column
  // was saved as. The text and a missing rate are filled in client-side on load.
  lines: { itemId: string; locationId: string; unitId: string; quantity: string; unitPrice: string; unitCost: string; marketPurchase?: boolean }[];
};

// Used as a page by /sales (a new sale, which is what that route now opens
// straight into) and /sales/[id], and as the body of the edit popup on the
// invoice list. `onDone` is what tells the three apart: a popup closes itself,
// a page navigates.
export function SaleFormPage({
  companyOptions,
  customerOptions,
  itemOptions,
  unitOptions,
  bankAccountOptions,
  cashAccountOptions,
  taxOptions,
  conversionOptions,
  taxSettings,
  saleId,
  defaults,
  title,
  onDone,
  onSaving,
  onDeleting,
}: {
  companyOptions: Option[];
  customerOptions: ScopedOption[];
  itemOptions: ItemOption[];
  unitOptions: Option[];
  bankAccountOptions: Option[];
  cashAccountOptions: ScopedOption[];
  chequeOptions: Option[];
  taxOptions: TaxOption[];
  conversionOptions: UnitConversionOption[];
  taxSettings: Record<string, Record<string, string>>;
  saleId?: string;
  defaults?: SaleDefaults;
  // Heading shown on the same row as Clear / Delete. Omitted inside a dialog,
  // which has a title bar of its own.
  title?: string;
  onDone?: () => void;
  // The invoice list's hooks: the row takes the change and the popup steps aside
  // the moment Save is pressed. Called from inside the action below, which is the
  // only place React accepts an optimistic update from.
  //
  // Nothing has to report a failure back: the list derives whether this popup is
  // hidden from its own pending set, and React clears that when the action settles
  // — so an error, or a question about receipts to release, brings the popup back
  // with every typed row and the question itself still standing. See
  // lib/optimistic-records.ts.
  onSaving?: (formData: FormData) => void;
  // Forwarded to the cancel button below, which is inside this form and so can't
  // be handed the callback by the list directly.
  onDeleting?: () => void;
}) {
  const router = useRouter();
  const { channels, selected: selectedChannel } = useChannels();
  const isEdit = !!saleId;
  // The draft key is composed per render from the logged-in user: SessionSeed
  // (in the layout, above this form) sets the id before children render, so the
  // first render already carries the scoped key and no write ever lands under
  // an unscoped one. Reactive read so a late-arriving id re-keys the form.
  const userId = useClientUserId();
  const saleDraftKey = isEdit ? `edit:${userId}:documents:${saleId}` : userId ? `${SALE_DRAFT_KEY}:${userId}` : SALE_DRAFT_KEY;

  // Grid refs first: the reset below focuses the first cell, and both the reset
  // and the action that calls it have to be declared before use.
  const formRef = useRef<HTMLFormElement>(null);
  const gridRef = useRef<HTMLTableSectionElement>(null);
  function focusCell(r: number, c: number) {
    gridRef.current?.querySelector<HTMLInputElement>(`[data-cell="${r}-${c}"]`)?.focus();
  }

  // The Counter contact of one company — a sale must not reference another
  // company's contact, and the reset needs this too, so it isn't inlined.
  function counterId(company: string) {
    // This company's own Counter wins; a global one stands in when it hasn't got
    // one of its own.
    const candidates = customerOptions.filter((c) => c.name === DEFAULT_CUSTOMER && inCompany(company)(c));
    return (candidates.find((c) => c.companyId === company) ?? candidates[0])?.id ?? "";
  }

  // Which way the Paid select starts, for the company being sold from. Used on
  // first render, on switching company, and on the reset after a save — so all
  // three agree instead of "yes" being written in three places.
  function defaultPaidMode(currentSaleType?: SaleType): PaidMode {
    return defaultChannelPaidMode(channels,currentSaleType??saleType);
  }

  // An edit gets the saved lines plus one blank row at the bottom, the same way
  // a new sale starts with four. Without that spare there is nothing to type
  // into — the grid only grows when the *last* row is edited, and on an existing
  // sale every row was already filled, so an invoice could never gain an item.
  const [lines, setLines] = useState<Line[]>(() =>
    defaults
      ? [
          ...defaults.lines.map(({ unitCost, ...l }) => ({
            ...l,
            itemText: itemOptions.find((it) => it.id === l.itemId)?.name ?? "",
            unitText: unitOptions.find((u) => u.id === l.unitId)?.name ?? "",
            // What was typed on this line wins over the item's current rate list price.
            listPrice: rate1(unitCost || itemOptions.find((it) => it.id === l.itemId)?.rate),
            marketPurchase: Boolean(l.marketPurchase),
          })),
          emptyLine(),
        ]
      : [emptyLine(), emptyLine(), emptyLine(), emptyLine()],
  );
  const saleColumns = useMemo<ColumnDef[]>(() => [
    { key: "__sno", label: "#", width: 48 }, { key: "item", label: "Item", width: 220 },
    { key: "unit", label: "Unit", width: 96 }, { key: "quantity", label: "Qty", width: 84 },
    { key: "unitPrice", label: "Unit Price", width: 104 }, { key: "rateList", label: "Rate List", width: 104 },
    { key: "total", label: "Total", width: 116 }, { key: "marketPurchase", label: "Market Buy", width: 88 }, { key: "remove", label: "", width: 44 },
  ], []);
  const sizingRows = useMemo<Row[]>(() => lines.map((line, index) => ({ __sno: index + 1, item: line.itemText, unit: line.unitText, quantity: line.quantity, unitPrice: line.unitPrice, rateList: line.listPrice, total: line.quantity && line.unitPrice ? money(Number(line.quantity) * Number(line.unitPrice)) : "" })), [lines]);
  const saleGridContainer = useRef<HTMLDivElement>(null);
  const { measured: saleGridMeasured, getWidth: gridWidth, minimumWidth: saleMinimumWidth, tableWidth: saleTableWidth } = useTableColumnLayout(saleColumns, sizingRows, saleGridContainer);
  const [companyId, setCompanyId] = useState(
    () => defaults?.companyId ?? companyOptions.find((c) => c.name === "Royal Hardware")?.id ?? "",
  );
  // One box each, no Rs/% selector beside it: a bare number is rupees, a number
  // ending in % is a percentage of the subtotal. The stored value was always the
  // resolved amount, so an existing sale loads as the plain figure.
  const [discountTotal, setDiscountTotal] = useState(() => (defaults?.discountTotal && Number(defaults.discountTotal) !== 0 ? defaults.discountTotal : ""));
  const [taxId, setTaxId] = useState(() => defaults?.taxId ?? taxSettings[companyId]?.default_sales_tax_id ?? "");
  const [shippingTotal, setShippingTotal] = useState(() => (defaults?.shippingTotal && Number(defaults.shippingTotal) !== 0 ? defaults.shippingTotal : ""));
  const [contactId, setContactId] = useState(() => defaults?.contactId ?? counterId(companyId));
  const [customerText, setCustomerText] = useState(() =>
    defaults ? (customerOptions.find((c) => c.id === defaults.contactId)?.name ?? "") : DEFAULT_CUSTOMER,
  );
  const initialSaleType = defaults?.saleType ?? entryChannel(channels, selectedChannel);
  const [saleType, setSaleType] = useState<SaleType>(initialSaleType);
  // A sale is paid in full, part paid, or not at all. Part paid carries how much
  // came in; the rest of the grand total stays owed.
  const [isPaid, setIsPaid] = useState<PaidMode>(() =>
    defaults ? (defaults.salePaidMode as PaidMode ?? (defaults.isPaid ? "yes" : Number(defaults.paidAmount)>0 ? "partial" : "no")) : defaultPaidMode(initialSaleType));
  const [paidAmount,setPaidAmount]=useState(()=>defaults?.paidAmount??"");
  const [paymentParts,setPaymentParts]=useState<SalePaymentPart[]>(()=>defaults?.paymentParts?.length?defaults.paymentParts:[{type:"cash",accountId:cashAccountOptions.find(inCompany(companyId))?.id??"",amount:""}]);
  const [settlementType, setSettlementType] = useState<SettlementType>(defaults?.settlementType === "account" ? "account" : "cash");
  const [documentDate, setDocumentDate] = useState(() => defaults?.documentDate ?? todayISO());
  const [settlementAccounts, setSettlementAccounts] = useState<Record<string, string>>({});

  // --- Draft ----------------------------------------------------------------
  // Everything above, kept in localStorage while it's being typed, so a crash
  // between typing and saving doesn't cost the sale. The case that loses work
  // isn't a failed action — that keeps its state — it's a *render* that throws
  // (a database blip while the page reloads after a save), because the error
  // boundary replaces the whole form.
  //
  // components/ui/useDraft.tsx owns the store read, the offer/restore/discard
  // logic and the save-on-change effect; this form only names its draft and how
  // a restored one is written back into the setters above.
  //
  // An edit retains the version it was opened from, never rebasing old input
  // onto another person's later changes.
  const draftState = { _revision: defaults?._revision, lines, companyId, contactId, customerText, discountTotal, taxId, shippingTotal, isPaid, paidAmount, settlementType, documentDate, saleType, settlementAccounts, paymentParts };
  type SaleDraft = typeof draftState;

  const { offerDraft, canRestore, download, restore: restoreDraft, discard: discardDraft } = useDraft<SaleDraft>(saleDraftKey, {
    state: draftState,
    enabled: !isEdit || !!defaults?._revision,
    skipInitialSave: true,
    canRestore: (d) => Array.isArray(d.lines) && (!isEdit || d._revision === defaults?._revision),
    // A draft of a form nobody typed into is noise; only an unfinished sale is
    // worth offering back.
    hasContent: (d) => isEdit || d.lines?.some((l) => l.itemText?.trim() || l.quantity?.trim()) || !!d.paidAmount || d.paymentParts?.some(row=>!!row.amount.trim()) || Number(d.discountTotal) !== 0 || Number(d.shippingTotal) !== 0 || !!d.documentDate && d.documentDate !== todayISO() || !!d.saleType && d.saleType !== DEFAULT_SALE_TYPE || Object.keys(d.settlementAccounts ?? {}).length > 0 || !!d.customerText && d.customerText !== DEFAULT_CUSTOMER,
    // Restoring is a click, not something that happens on its own. Silently
    // repopulating a form is worse than losing it: the shop would post a sale
    // it believed it had typed fresh.
    apply: (d) => {
      setLines(d.lines.map((line) => ({ ...line, marketPurchase: Boolean(line.marketPurchase) })));
      setCompanyId(companyOptions.some((company) => company.id === d.companyId) ? d.companyId : companyOptions[0]?.id ?? "");
      setContactId(d.contactId);
      setCustomerText(d.customerText);
      setDiscountTotal(d.discountTotal);
      setTaxId(d.taxId);
      setShippingTotal(d.shippingTotal);
      setIsPaid(d.isPaid);
      setPaidAmount(d.paidAmount);
      setPaymentParts(d.paymentParts??[{type:"cash",accountId:"",amount:""}]);
      setSettlementType(d.settlementType === "account" ? "account" : "cash");
      setDocumentDate(d.documentDate ?? defaults?.documentDate ?? todayISO());
      setSaleType(d.saleType ?? defaults?.saleType ?? DEFAULT_SALE_TYPE);
      setSettlementAccounts(d.settlementAccounts ?? {});
    },
  });

  // Cash accounts belong to a company, so only the selected company's drawers are
  // offered — otherwise a Royal Hardware sale could be settled into M52's cash.
  const visibleCashAccounts = cashAccountOptions.filter((a) => a.companyId === companyId);
  const settlementFieldName = settlementType === "account" ? "bankAccountId" : settlementType === "cash" ? "cashAccountId" : "chequeId";
  const settlementDefault =
    settlementType === "account"
      ? defaults?.bankAccountId
      : settlementType === "cash"
        ? (defaults?.cashAccountId ?? visibleCashAccounts.find((o) => o.name === DEFAULT_CASH_ACCOUNT)?.id)
        : defaults?.chequeId;
  const itemOpts = itemOptions;
  const unitOpts = unitOptions;
  const customerOpts = customerOptions;

  function unitsForLine(line: Line) {
    const item = itemOpts.find((option) => option.id === line.itemId);
    if (!item) return unitOpts;
    const allowed = new Set(unitIdsForProduct(item.id, item.baseUnitId, conversionOptions));
    return unitOpts.filter((unit) => allowed.has(unit.id));
  }

  // Creating a sale used to navigate to the one just created, which put the next
  // sale two clicks away — the shop enters them back to back. It empties the form
  // instead; the success message links to what was created.
  function resetForm(keepDate = false) {
    // The sale is stored; the copy of it that was only in this browser has
    // nothing left to protect. Cleared before the state updates so a render that
    // throws on the way out can't leave the finished sale sitting there as an
    // unsaved draft.
    if (!isEdit) clearDraft(saleDraftKey);
    setLines([emptyLine(), emptyLine(), emptyLine(), emptyLine()]);
    setContactId(counterId(companyId));
    setCustomerText(DEFAULT_CUSTOMER);
    setDiscountTotal("");
    setTaxId(taxSettings[companyId]?.default_sales_tax_id ?? "");
    setShippingTotal("");
    setIsPaid(defaultPaidMode(entryChannel(channels, selectedChannel)));
    setPaidAmount("");
    setPaymentParts([{type:"cash",accountId:cashAccountOptions.find(inCompany(companyId))?.id??"",amount:""}]);
    setSettlementType("cash");
    if (!keepDate) setDocumentDate(todayISO());
    setSaleType(entryChannel(channels, selectedChannel));
    setSettlementAccounts({});

    focusCell(0, 0);
  }

  // Same reset, but by hand — for a sale started wrong rather than one just
  // saved. Confirms only when there's something to lose, so an empty form clears
  // without a prompt.
  function clearForm() {
    const started = lines.some((l) => l.itemText.trim() || l.quantity.trim() || l.unitPrice.trim()) || !!paidAmount || paymentParts.some(row=>!!row.amount.trim());
    if (started && !confirm("Clear this sale and start over?")) return;
    resetForm();
  }

  // The reset and the navigation hang off the action rather than an effect on
  // `state`: an effect that setStates on every result is a cascading render, and
  // this only has to happen once, where the result arrives.
  //
  // New sales are entered back to back, so a created one clears the form and
  // stays put. A saved edit is finished business — it goes back to the list.
  //
  // One id per *save*, not per open form. It is claimed by the server inside the
  // same transaction as the sale, so a replayed submit can't post twice — but the
  // claim outlives the save by a day, so a form that stays open for the next sale
  // has to stop sending the spent one. Re-minted on a confirmed success only; see
  // the success branch below for why a failure must keep it.
  const [operationId, setOperationId] = useState(() => crypto.randomUUID());
  // Reducing an invoice below what has already been received against it releases
  // the difference onto the customer's next outstanding invoice. That is allowed —
  // nobody has to go and unlink receipts by hand first — but it is not done
  // silently: the server refuses once, saying what would move, and this holds the
  // acknowledgement for exactly the next submit. Set from the result rather than
  // left sticky, so a second, different reduction is asked about again.
  const [confirming, setConfirming] = useState(false);
  const [state, action, pending] = useActionState(async (prev: SaleActionState, formData: FormData) => {
    // First thing in the action, because React only honours an optimistic update
    // made inside one. The list has the invoice row take the change and puts this
    // popup out of the way. React reverts that the moment this action settles, so
    // an error — or a question about receipts to release — brings the popup
    // straight back with everything the user typed still in it.
    onSaving?.(formData);
    // A transport failure (response lost after the server committed) must not
    // throw into the error boundary — that unmounts the form, and a restored
    // draft would mint a fresh operation id and post the sale twice. Keep the
    // form and its id alive; a replayed Save is then refused server-side.
    let result: SaleActionState;
    try {
      result = isEdit ? await updateSale(saleId!, prev, formData) : await createSale(prev, formData);
    } catch {
      return { error: TRANSPORT_ERROR_MESSAGE };
    }
    setConfirming(!!result?.needsConfirmation);
    if (result?.success) {
      // Whatever happens next — a dialog closing, a route change, a page that
      // fails to re-render — this sale is saved, so its draft goes now.
      if (!isEdit) clearDraft(saleDraftKey);
      // This sale's id is spent: the server keeps the claim permanently, so sending
      // it again would have the next sale refused as a replay of this one — saying
      // "already recorded" while writing nothing. A confirmed success is the one
      // moment it is safe to mint a new one: the response came back, so there is
      // no unknown outcome left for the old id to protect. A failure keeps it, on
      // purpose — after a lost response the save may well have landed, and the
      // spent id is what stops the retry from posting it twice.
      setOperationId(crypto.randomUUID());
      if (onDone) onDone();
      else if (isEdit) router.push("/sales/invoices");
      else resetForm(true);
    }
    return result;
  }, undefined);

  // Editing the last row grows the grid, so there is always one spare row below
  // the one being typed into — that's what the "+ Add item" button was for.
  // Trailing blank rows cost nothing: the server drops any line with no item or
  // no quantity.
  function patchLine(i: number, patch: (l: Line) => Line) {
    setLines((prev) => {
      const next = prev.map((l, idx) => (idx === i ? patch(l) : l));
      return i === prev.length - 1 ? [...next, emptyLine()] : next;
    });
  }

  function updateLine(i: number, patch: Partial<Line>) {
    patchLine(i, (l) => ({ ...l, ...patch }));
  }

  // Customers and items belong to one company; a sale must not mix companies, so
  // the dropdowns show only the selected company's rows, not the whole scope.
  const visibleCustomers = useMemo(() => customerOpts.filter(inCompany(companyId)), [customerOpts, companyId]);
  const visibleItems = useMemo(() => itemOpts.filter((it) => it.companyId === companyId), [itemOpts, companyId]);
  const visibleItemOptions = useMemo(
    () =>
      visibleItems.map((it) => ({
        ...it,
        meta: it.salesRate !== null && it.salesRate !== "" && Number.isFinite(Number(it.salesRate)) ? money(it.salesRate) : undefined,
      })),
    [visibleItems],
  );

  // Switching company drops any customer/line item from the old one so a stale id
  // can't be submitted against the new company — the customer falls back to the
  // new company's Counter. A typed-but-unmatched item keeps its text, only the
  // resolved itemId clears.
  // Done on change (not in an effect) — it's a response to the user's action.


  // Picking a catalog item fills both price columns from what that item is known
  // to cost and to sell for: the rate list (last purchase) into the reference
  // column, the selling price (last sold, the products page's Sales Rate) into
  // the unit price. Both stay editable.
  //
  // They're only rewritten when the resolved item actually changes, so keystrokes
  // on a typed-in (new) item name don't wipe prices typed in beside it — while
  // switching off a catalog item still drops that item's numbers.
  function pickItem(i: number, name: string) {
    const opt = visibleItems.find((it) => it.name === name);
    patchLine(i, (l) => {
      const sameItem = (opt?.id ?? "") === l.itemId;
      return {
        ...l,
        itemText: name,
        itemId: opt?.id ?? "",
        unitId: sameItem ? l.unitId : (opt?.baseUnitId ?? ""),
        unitText: sameItem ? l.unitText : (unitOpts.find((unit) => unit.id === opt?.baseUnitId)?.name ?? ""),
        listPrice: sameItem ? l.listPrice : rate1(opt?.rate),
        unitPrice: sameItem ? l.unitPrice : rate1(opt?.salesRate),
      };
    });
  }

  function pickUnit(i: number, name: string) {
    const unitId = unitsForLine(lines[i]).find((unit) => unit.name === name)?.id ?? "";
    patchLine(i, (line) => {
      const item = itemOpts.find((option) => option.id === line.itemId);
      const currentMultiplier = item ? multiplierToBase(item.id, line.unitId, item.baseUnitId, conversionOptions) : 1;
      const nextMultiplier = item ? multiplierToBase(item.id, unitId, item.baseUnitId, conversionOptions) : 1;
      return {
        ...line,
        unitText: name,
        unitId,
        listPrice: item ? priceBetweenUnits(line.listPrice, currentMultiplier, nextMultiplier, item.rate) : line.listPrice,
        unitPrice: item ? priceBetweenUnits(line.unitPrice, currentMultiplier, nextMultiplier, item.salesRate) : line.unitPrice,
      };
    });
  }

  const subtotal = round1(lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0), 0));
  const discountAmount = resolveAdjustment(discountTotal, subtotal);
  const selectedTax = taxOptions.find((tax) => tax.id === taxId);
  const taxInclusive = taxSettings[companyId]?.tax_prices_include_tax === "true";
  const taxCalculation = calculateTax(
    lines.map((line) => ({
      lineTotal: (Number(line.quantity) || 0) * (Number(line.unitPrice) || 0),
      taxable: itemOpts.find((item) => item.id === line.itemId)?.taxable ?? false,
    })),
    discountAmount,
    Number(shippingTotal) || 0,
    Number(selectedTax?.rate ?? 0),
    taxInclusive,
  );
  const taxAmount = taxCalculation.taxTotal;
  const grandTotal = taxCalculation.grandTotal;
  // Clamped the same way the server clamps it, so the balance on screen is the
  // balance that gets stored.
  const noItems=lines.every(row=>!row.itemText.trim()&&!row.quantity.trim()&&!row.unitPrice.trim());
  const paymentOnlyCustomer=noItems&&!isEdit&&customerText.trim().toLowerCase()!=="counter";
  const paidNow = Math.round((isPaid==="mixed"?paymentParts.reduce((sum,row)=>sum+(Number(row.amount)||0),0):isPaid==="yes"&&!paymentOnlyCustomer?grandTotal:(isPaid==="partial"||isPaid==="yes"&&paymentOnlyCustomer)?Math.max(Number(paidAmount)||0,0):0)*100)/100;

  // What this customer owed before today. Fetched on the customer (never on
  // every keystroke of the grid), and dropped to zero for a walk-in with no
  // record yet — a typed-in new name has nothing outstanding by definition.
  const [previousBalance, setPreviousBalance] = useState(0);
  useEffect(() => {
    let cancelled = false;
    // A blank contact resolves to 0 server-side, so there's no early return to
    // write — and no setState in the effect body, which would cascade a render.
    getCustomerOutstanding(contactId, saleId, saleType)
      .then((owed) => !cancelled && setPreviousBalance(owed))
      .catch(() => !cancelled && setPreviousBalance(0));
    return () => {
      cancelled = true;
    };
  }, [contactId, saleId, saleType]);

  // Shown only when there is something to show — a customer square with us adds
  // two lines of nothing to every invoice otherwise.
  const totalDue = Math.round((grandTotal + previousBalance)*100)/100;
  const totalBalance = Math.round((totalDue - paidNow)*100)/100;
  const isDirectPayment = paymentOnlyCustomer && paidNow > 0;
  const totalsBlock = (
    <>
      <span>Subtotal: {money(subtotal)}</span>
      <span className="font-semibold">Grand Total: {money(grandTotal)}</span>
      {previousBalance !== 0 && (
        <>
          <span className="text-steel">Previous Balance ({previousBalance > 0 ? "Receivable" : "Payable"}): {money(Math.abs(previousBalance))}</span>
          <span className="font-semibold text-navy-800">{totalDue >= 0 ? `Total Due: ${money(totalDue)}` : `Total Due (Payable): ${money(Math.abs(totalDue))}`}</span>
        </>
      )}
    </>
  );

  return (
    <>
      <form data-command-table={isEdit ? "documents" : undefined} data-command-record={saleId} data-command-revision={defaults?._revision} data-recovery-key={isEdit ? saleDraftKey : undefined} data-draft-key={isEdit ? undefined : saleDraftKey} ref={formRef} action={action} className="sale-form flex min-w-0 flex-col gap-5">
        <input type="hidden" name="operationId" value={operationId} />
        <input type="hidden" name="confirmAllocations" value={confirming ? "1" : ""} />
        <input
          type="hidden"
          name="linesJson"
          value={JSON.stringify(
            lines.map((l) => ({
              ...l,
              itemName: l.itemText,
              unitName: l.unitText,
              // unit_cost used to be sent as the line total, a duplicate of
              // line_total that nothing read. It now carries the rate column —
              // a real per-unit cost, which is what the column name says.
              unitCost: l.listPrice,
            })),
          )}
        />

        {/* Heading and its actions on one line. Clear only on a new sale: on an
            existing one it would wipe what was loaded from the database and
            leave the edit form pointing at nothing. */}
        <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4">
          {title ? <h1 className="text-xl text-navy-800">{title}</h1> : <span />}
          {isEdit ? (
            <DeleteSaleButton saleId={saleId!} onDone={onDone} onDeleting={onDeleting} />
          ) : (
            <button
              type="button"
              onClick={clearForm}
              className="h-9 rounded border border-sand px-4 text-sm font-medium text-steel hover:bg-ivory hover:text-navy-800"
            >
              Clear
            </button>
          )}
        </div>

        {/* An unfinished sale from before — a crash, a closed tab, a reload.
            Offered, never applied on its own. */}
        {offerDraft && <DraftBanner noun={isEdit ? "sale edit" : "sale"} onRestore={restoreDraft} onDiscard={discardDraft} canRestore={canRestore} onDownload={download} />}
        {isEdit && !defaults?._revision && <p role="alert" className={errorTextClass}>Refresh this page to load the record version before editing.</p>}
        <fieldset disabled={offerDraft || isEdit && !defaults?._revision} className="contents">

        {/* --- documents header --- */}
        <div className="flex flex-col gap-3">
          <span className={sectionTitleClass}>Document</span>
          <div className="flex flex-wrap gap-3">
            <input type="hidden" name="companyId" value={companyId} />
            <label className={`${labelClass} w-full sm:w-56`}>
              <span className={labelTextClass}>Customer</span>
              <ComboBox
                value={customerText}
                options={visibleCustomers}
                placeholder="Pick a customer or type a new one"
                className={fieldClass}
                inputProps={{ required: true }}
                onChange={(name) => {
                  setCustomerText(name);
                  setContactId(visibleCustomers.find((c) => c.name === name)?.id ?? "");
                }}
              />
              <input type="hidden" name="contactId" value={contactId} />
              <input type="hidden" name="contactName" value={customerText} />
            </label>
            <label className={`${labelClass} w-full sm:w-40`}>
              <span className={labelTextClass}>Document Date</span>
              <DateField name="documentDate" required value={documentDate} onChange={setDocumentDate} className={fieldClass} />
            </label>
            <ChannelField value={saleType} onChange={value=>{setSaleType(value);if(!isEdit)setIsPaid(defaultPaidMode(value));}} className="w-full sm:w-52" />
            {/* The numbers being watched while lines are typed, and the totals
                block is below the fold on a long sale — so they're repeated here
                at the end of the header row, styled exactly as they are down
                there. */}
            <div className="flex w-full flex-col items-end justify-end gap-0.5 text-sm text-ink sm:ml-auto sm:w-auto">{totalsBlock}</div>
          </div>
        </div>

        {/* --- document_lines: Excel-style grid. Location is always the shop, so
            it isn't shown here; the server stamps it on save. --- */}
        <div className="flex flex-col gap-2">
          <span className={sectionTitleClass}>Items</span>
          <div ref={saleGridContainer} className="overflow-x-hidden rounded border border-sand md:overflow-x-auto">
            <table data-column-layout="managed" className="sale-items-grid md:table-fixed border-collapse text-sm" style={{ width: saleGridMeasured ? saleTableWidth : "100%", minWidth: saleMinimumWidth }}>
              <colgroup>{saleColumns.map((column) => <col key={column.key} style={{ width: gridWidth(column) }} />)}</colgroup>
              <thead>
                <tr>
                  <th data-column-key="__sno" className={`${thClass} text-right`}>#</th>
                  <th data-column-key="item" className={thClass}>Item</th>
                  <th data-column-key="unit" className={thClass}>Unit</th>
                  <th data-column-key="quantity" className={`${thClass} text-right`}>Qty</th>
                  <th data-column-key="unitPrice" className={`${thClass} text-right`}>Unit Price</th>
                  <th data-column-key="rateList" className={`${thClass} text-right`} title="Cost per unit from the rate list">Rate List</th>
                  <th data-column-key="total" className={`${thClass} text-right`}>Total</th>
                  <th data-column-key="marketPurchase" className={`${thClass} text-center`} title="Buy specifically from the market to fulfil this sale">Market Buy</th>
                  <th data-column-key="remove" className="border border-sand" />
                </tr>
              </thead>
              <tbody ref={gridRef} {...gridSelectionProps} onKeyDown={(e) => gridKeyDown(e, gridRef)}>
                {lines.map((line, r) => (
                  <tr key={r}>
                    {/* Row number: the line's position, not something typed into. */}
                    <td className="sale-line-number border border-sand px-2 text-right text-xs tabular-nums text-steel">{r + 1}</td>
                    <td className={`${tdClass} sale-line-item`}>
                      <ComboBox
                        value={line.itemText}
                        options={visibleItemOptions}
                        placeholder="Item"
                        className={cellInput}
                        // data-shortcut="i" marks the first line's item box so
                        // Ctrl+I can jump to it from anywhere in the form.
                        inputProps={{ "data-cell": `${r}-0`, "aria-label": `Item for line ${r + 1}`, ...(r === 0 ? { "data-shortcut": "i" } : {}) }}
                        onChange={(name) => pickItem(r, name)}
                      />
                    </td>
                    <td data-label="Unit" className={`${tdClass} sale-line-unit`}>
                      <ComboBox
                        value={line.unitText}
                        options={unitsForLine(line)}
                        placeholder="Unit"
                        className={cellInput}
                        inputProps={{ "data-cell": `${r}-1`, "aria-label": `Unit for line ${r + 1}` }}
                        onChange={(name) => pickUnit(r, name)}
                      />
                    </td>
                    <td data-label="Quantity" className={`${tdClass} sale-line-quantity`}>
                      <input
                        data-cell={`${r}-2`}
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder="Qty"
                        aria-label={`Quantity for line ${r + 1}`}
                        value={line.quantity}
                        onChange={(e) => updateLine(r, { quantity: e.target.value })}
                        className={`${cellInput} text-right`}
                      />
                    </td>
                    {/* Cost rate: prefilled from the rate list when the item has
                        purchase history, typed in when it doesn't (a new item has
                        no history, and this is where its first rate comes from). */}
                    <td data-label="Unit price" className={`${tdClass} sale-line-price`}>
                      <input
                        data-cell={`${r}-3`}
                        type="number"
                        min="0"
                        step="any"
                        placeholder="Price"
                        aria-label={`Unit price for line ${r + 1}`}
                        value={line.unitPrice}
                        onChange={(e) => updateLine(r, { unitPrice: e.target.value })}
                        className={`${cellInput} text-right`}
                      />
                    </td>
                    <td data-label="Rate list" className={`${tdClass} sale-line-rate`}>
                      <input
                        data-cell={`${r}-4`}
                        type="number"
                        min="0"
                        step="any"
                        placeholder="Rate"
                        aria-label={`Rate list for line ${r + 1}`}
                        value={line.listPrice}
                        onChange={(e) => updateLine(r, { listPrice: e.target.value })}
                        className={`${cellInput} text-right text-steel`}
                      />
                    </td>
                    <td className="sale-line-total border border-sand px-2 text-right tabular-nums text-steel">
                      {/* Blank on an untouched row rather than 0.00 — the empty
                          rows are just spare space to type into. */}
                      <span className="numeric-contain" aria-label={`Line ${r + 1} total`}>{line.quantity && line.unitPrice ? money((Number(line.quantity) || 0) * (Number(line.unitPrice) || 0)) : ""}</span>
                    </td>
                    <td data-label="Market buy" className="sale-line-market border border-sand text-center">
                      <input
                        type="checkbox"
                        checked={Boolean(line.marketPurchase)}
                        onChange={(event) => updateLine(r, { marketPurchase: event.target.checked })}
                        aria-label={`Market purchase for line ${r + 1}`}
                        className="h-4 w-4 accent-navy-800"
                      />
                    </td>
                    <td className="sale-line-remove border border-sand text-center">
                      <button
                        type="button"
                        onClick={() => setLines((prev) => (prev.length > 1 ? prev.filter((_, idx) => idx !== r) : prev))}
                        className="text-steel hover:text-error"
                        aria-label="Remove line"
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* --- totals: discount/tax/shipping applied after items, grand total last --- */}
        <div className="flex flex-col gap-3 rounded border border-sand p-3">

          <div className="flex flex-wrap gap-3">
            {/* Text, not number: "5%" has to be typeable. What goes to the
                server is still the resolved amount in the hidden field. */}
            <label className={`${labelClass} w-full sm:w-40`}>

              <input
                type="text"
                inputMode="decimal"
                data-type="number"
                placeholder="Discount"
                aria-label="Discount"
                data-shortcut="d"
                value={discountTotal}
                onChange={(e) => setDiscountTotal(e.target.value)}
                className={fieldClass}
              />
              <input type="hidden" name="discountTotal" value={discountAmount.toFixed(2)} />
            </label>
            <label className={`${labelClass} w-full sm:w-56`}>

              <select name="taxId" data-shortcut="t" aria-label="Tax" value={taxId} onChange={(event) => setTaxId(event.target.value)} className={fieldClass}>
                <option value="">Tax</option>
                {taxOptions.map((tax) => <option key={tax.id} value={tax.id}>{tax.name} ({tax.rate}%)</option>)}
              </select>
              {selectedTax && <span className="text-xs text-steel">{taxInclusive ? "Included in taxable prices" : "Added to taxable products"}</span>}
            </label>
            <label className={`${labelClass} w-full sm:w-40`}>

              <input
                name="shippingTotal"
                type="number"
                min="0"
                step="0.1"
                placeholder="Shipping"
                aria-label="Shipping"
                data-shortcut="s"
                value={shippingTotal}
                onChange={(e) => setShippingTotal(e.target.value)}
                className={`${fieldClass}`}
              />
            </label>
          </div>
          <div className="flex flex-col items-end gap-0.5 border-t border-sand pt-2 text-sm text-ink">
            {discountAmount > 0 && <span className="text-steel">Discount: -{money(discountAmount)}</span>}
            {taxAmount > 0 && <span className="text-steel">Tax{taxInclusive ? " (included)" : ""}: {taxInclusive ? "" : "+"}{money(taxAmount)}</span>}
            {totalsBlock}
          </div>
        </div>

        <div className="flex flex-wrap items-start gap-3">
          <label className={`${labelClass} w-full sm:w-52`}>
            <span className={labelTextClass}>Paid?</span>
            <select name="isPaid" value={isPaid} onChange={(e) => setIsPaid(e.target.value as PaidMode)} className={fieldClass}>
              <option value="no">No</option>
              <option value="partial">Partial</option>
              <option value="yes">Yes</option>
              <option value="mixed">Mixed</option>
            </select>
          </label>
          {isPaid !== "no" && isPaid !== "mixed" && <label className={`${labelClass} w-full sm:w-80`}>
            <span className={labelTextClass}>Payment account</span>
            <select required value={`${settlementType}:${settlementAccounts[`${settlementType}:${companyId}`] ?? settlementDefault ?? ""}`} onChange={(event) => { const [type, id] = event.target.value.split(":"); setSettlementType(type as SettlementType); setSettlementAccounts((previous) => ({ ...previous, [`${type}:${companyId}`]: id })); }} className={fieldClass}>
              <option value={`${settlementType}:`} disabled>Select a payment account</option>
              <optgroup label="Cash accounts">{visibleCashAccounts.map((account) => <option key={account.id} value={`cash:${account.id}`}>{account.name}</option>)}</optgroup>
              <optgroup label="Bank accounts">{bankAccountOptions.map((account) => <option key={account.id} value={`account:${account.id}`}>{account.name}</option>)}</optgroup>
            </select>
            <input type="hidden" name="settlementType" value={settlementType} />
            <input type="hidden" name={settlementFieldName} value={settlementAccounts[`${settlementType}:${companyId}`] ?? settlementDefault ?? ""} />
          </label>}
          {(isPaid === "partial" || isPaid === "yes" && paymentOnlyCustomer) && (
            <label className={`${labelClass} w-full sm:w-40`}>
              <span className={labelTextClass}>Amount Paid</span>
              <input
                type="number"
                min="0"
                placeholder="Paid"
                step="0.01"
                value={paidAmount}
                onChange={(e) => setPaidAmount(e.target.value)}
                className={`${fieldClass}`}
              />
            </label>
          )}
          {isPaid==="mixed"&&<div className="flex min-w-0 flex-1 flex-col gap-2">
            {paymentParts.map((part,index)=><div key={index} className="flex flex-wrap items-end gap-2">
              <label className={`${labelClass} min-w-48 flex-1`}><span className={labelTextClass}>Payment account {index+1}</span>
                <select required aria-label={`Mixed payment account ${index+1}`} className={fieldClass} value={`${part.type}:${part.accountId}`} onChange={event=>{const [type,accountId]=event.target.value.split(":");setPaymentParts(rows=>rows.map((row,i)=>i===index?{...row,type:type as "cash"|"account",accountId}:row));}}>
                  <option value={`${part.type}:`} disabled>Choose payment account</option>
                  <optgroup label="Cash accounts">{visibleCashAccounts.map(account=><option key={account.id} value={`cash:${account.id}`}>{account.name}</option>)}</optgroup>
                  <optgroup label="Bank accounts">{bankAccountOptions.map(account=><option key={account.id} value={`account:${account.id}`}>{account.name}</option>)}</optgroup>
                </select>
              </label>
              <label className={`${labelClass} w-36`}><span className={labelTextClass}>Amount Paid</span><input required aria-label={`Mixed amount paid ${index+1}`} type="number" min="0.01" step="0.01" value={part.amount} className={fieldClass} onChange={event=>setPaymentParts(rows=>rows.map((row,i)=>i===index?{...row,amount:event.target.value}:row))}/></label>
              {index===paymentParts.length-1&&<button type="button" aria-label="Add payment account" disabled={paymentParts.length>=50} className="flex h-11 w-11 items-center justify-center rounded border border-sand text-xl text-navy-800" onClick={()=>setPaymentParts(rows=>[...rows,{type:"cash",accountId:"",amount:""}])}>+</button>}
              {paymentParts.length>1&&<button type="button" aria-label={`Remove payment account ${index+1}`} className="h-11 px-2 text-error" onClick={()=>setPaymentParts(rows=>rows.filter((_,i)=>i!==index))}>×</button>}
            </div>)}
            <input type="hidden" name="paymentsJson" value={JSON.stringify(paymentParts)}/>
          </div>}
          {isPaid !== "no" && (
            <div className="flex flex-col justify-center gap-0.5 self-stretch pt-5 text-sm">
              <span className="text-steel">Paid: {money(paidNow)}</span>
              <span className={totalBalance > 0 ? "font-semibold text-error" : totalBalance < 0 ? "font-semibold text-navy-800" : "font-semibold text-success"}>
                {totalBalance > 0 ? `Balance: ${money(totalBalance)}` : totalBalance < 0 ? `Balance (Payable): ${money(Math.abs(totalBalance))}` : `Balance: ${money(0)}`}
              </span>
            </div>
          )}
        </div>

        {/* The amount actually settled — the whole total when paid in full, so the
            server never has to infer it from the mode. */}
        <input type="hidden" name="paidAmount" value={paidNow.toFixed(2)} />

        {state?.error && (
          <p role={state.needsConfirmation ? "status" : "alert"} aria-live="polite" className={state.needsConfirmation ? confirmNoticeClass : errorTextClass}>{state.error}</p>
        )}
        {state?.success &&
          (isEdit ? (
            <p role="status" aria-live="polite" className={successTextClass}>{state?.queued ? "Saved on this device — waiting to sync." : "Saved."}</p>
          ) : (
            <p role="status" aria-live="polite" className={successTextClass}>
              {state.isPayment ? "Payment recorded — form cleared for the next one." : "Sale created — form cleared for the next one."}{" "}
              {state.id && (
                <Link href={state.isPayment ? "/payments" : `/sales/${state.id}`} className="underline">
                  View it
                </Link>
              )}
            </p>
          ))}
        <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
          <button
            type="submit"
            disabled={pending}
            className={`h-12 w-full rounded bg-navy-800 px-6 text-base font-semibold text-white hover:bg-navy-700 disabled:opacity-40 sm:w-fit${confirming ? " ring-2 ring-warning" : ""}`}
          >
            {pending
              ? isEdit
                ? "Saving…"
                : isDirectPayment
                  ? "Recording…"
                  : "Creating…"
              : confirming
                ? "Confirm & Save"
                : isEdit
                  ? "Save"
                  : isDirectPayment
                    ? "Record Payment"
                    : "Create Sale"}
          </button>
          <button
            type="button"
            onClick={() => (onDone ? onDone() : router.push("/sales/invoices"))}
            className="h-12 rounded px-4 text-sm font-medium text-steel hover:bg-ivory"
          >
            {onDone ? "Cancel" : "Back to Invoices"}
          </button>
        </div>
      </fieldset>
</form>
    </>
  );
}

// A plain button, not a <form> of its own: it now sits in the sale form's own
// heading row, and a form nested inside a form is invalid HTML — the browser
// drops the inner one and the click does nothing.
export function DeleteSaleButton({
  saleId,
  onDone,
  onDeleting,
}: {
  saleId: string;
  onDone?: () => void;
  // The list drops the row when this is called. Nothing reports a failure back:
  // the removal is optimistic state made inside the transition below, so React
  // puts the row back by itself if that transition ends without the cancellation
  // having happened. See lib/optimistic-records.ts.
  onDeleting?: () => void;
}) {
  const router = useRouter();
  // A transition rather than a boolean, because the optimistic removal below has
  // to live inside one: React reverts an optimistic update the moment the
  // transition that made it ends, and an async transition doesn't end until its
  // callback returns. So the row stays gone for exactly as long as the round trip
  // takes, and comes back by itself if the cancellation doesn't happen.
  const [pending, startCancel] = useTransition();
  const [error, setError] = useState<string | null>(null);

  // Annotated rather than inferred: the two branches would otherwise widen to a
  // union whose transport arm has no `needsConfirmation`, and the caller reads it.
  async function post(confirmAllocations: boolean): Promise<{ error?: string; needsConfirmation?: boolean }> {
    const formData = new FormData();
    formData.set("documentId", saleId);
    if (confirmAllocations) formData.set("confirmAllocations", "1");
    try {
      return await deleteSale(undefined, formData);
    } catch {
      return { error: TRANSPORT_ERROR_MESSAGE };
    }
  }

  function remove() {
    if (!confirm("Cancel this sale? Its history will remain and its stock and accounting effects will be reversed.")) return;
    setError(null);
    startCancel(async () => {
      // The list drops the row and puts the edit popup aside now, on this click,
      // rather than after two round trips. Every path out of here either finishes
      // the cancellation or leaves this transition without it, and in that second
      // case React puts the row back on its own.
      onDeleting?.();
      let result = await post(false);
      // Receipts settled against this invoice don't block the cancellation and
      // don't have to be unlinked by hand — they are released onto whatever else the
      // customer still owes on. But that is other people's money moving, so the
      // server refuses once and says how much. Its sentence is the question; asking
      // it and sending the answer back is the whole flow.
      if (result?.needsConfirmation && result.error) {
        // Saying no is a decision, not a failure: nothing was cancelled, and there
        // is nothing to report back as an error.
        if (!confirm(result.error)) return;
        result = await post(true);
      }
      if (result?.error) {
        setError(result.error);
        return;
      }
      // Leaving the deleted sale behind is part of the delete, not a reaction to
      // it. Inside a popup that means closing; on its own page, going back.
      if (onDone) onDone();
      else router.push("/sales/invoices");
    });
  }

  return (
    <div className="flex items-center gap-3">
      {error && <p className={errorTextClass}>{error}</p>}
      <button
        type="button"
        onClick={remove}
        disabled={pending}
        className="text-sm font-medium text-error hover:underline disabled:opacity-40"
      >
        {pending ? "Cancelling…" : "Cancel this sale"}
      </button>
    </div>
  );
}
