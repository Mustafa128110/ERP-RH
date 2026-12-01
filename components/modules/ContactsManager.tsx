"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { useNewEntry } from "@/components/layout/KeyboardShortcuts";
import { ContactEditForm, ContactBatchAddDialog, ContactsBatchEditDialog } from "@/components/modules/ContactForm";
import { MergeContactsDialog } from "@/components/modules/MergeContactsDialog";
import { getContact, getContactDeletionPreview, deleteContacts } from "@/lib/client-actions/contacts";
import { Dialog } from "@/components/ui/Dialog";
import { DataTable } from "@/components/ui/DataTable";
import { PageHeader } from "@/components/ui/PageHeader";
import { DetailHover } from "@/components/ui/DetailHover";
import { iconButtonClass, primaryIconButtonClass } from "@/components/ui/form-styles";
import { Icon } from "@/components/ui/Icon";
import type { ColumnDef, Row } from "@/lib/table";

const columns: ColumnDef[] = [
  {
    key: "displayName",
    label: "Name",
    sortable: true,
    // Balance and last activity: what you want to know about a contact before
    // deciding whether to open them. The columns already show how to reach them.
    render: (row) => (
      <DetailHover
        trigger={String(row.displayName)}
        heading={String(row.displayName)}
        width={296}
        rows={[
          ...(row.owesUs ? [{ label: "Owes us", value: String(row.owesUs) }] : []),
          ...(row.weOwe ? [{ label: "We owe", value: String(row.weOwe) }] : []),
          ...(!row.owesUs && !row.weOwe ? [{ label: "Balance", value: "Settled" }] : []),
          { label: "Invoices", value: String(row.documentCount ?? 0) },
          ...(row.lastDocument ? [{ label: "Last document", value: String(row.lastDocument) }] : []),
          { label: "Credit limit", value: String(row.creditLimit) },
          ...(row.taxNumber ? [{ label: "Tax number", value: String(row.taxNumber) }] : []),
        ]}
        footer={row.address ? String(row.address) : undefined}
        extraHeight={row.address ? 16 : 0}
      />
    ),
  },
  { key: "company", label: "Scope", badge: true },
  { key: "companyName", label: "Company Name" },
  { key: "phone", label: "Phone" },
  { key: "email", label: "Email" },
  { key: "city", label: "City" },
  { key: "creditLimit", label: "Credit Limit", align: "right" },
  { key: "status", label: "Status", badge: true },
];

type Option = { id: string; name: string };
type ContactDetail = Awaited<ReturnType<typeof getContact>> | null;
type ModalState = { kind: "batch" } | { kind: "edit"; id: string } | { kind: "batchEdit" } | { kind: "merge" } | null;

export function ContactsManager({ rows, companyOptions }: { rows: Row[]; companyOptions: Option[] }) {
  const [modal, setModal] = useState<ModalState>(null);
  // The table only carries display columns; the full record is fetched when a
  // row is opened, so the list query stays light.
  const [detail, setDetail] = useState<ContactDetail>(null);
  // Contacts created name-only from a sale or purchase line are the reason this
  // exists — tick the half-filled ones and finish them in one grid instead of
  // opening each in turn. Same tick column and Ctrl+Enter as the products list.
  const [selected, setSelected] = useState<string[]>([]);
  // A row's full record, prefetched on hover/touch so opening it is instant.
  // Kept on a ref so warming never renders.
  const warmed = useRef(new Map<string, ContactDetail>());
  const warming = useRef(new Set<string>());

  async function warm(id: string) {
    if (warmed.current.has(id) || warming.current.has(id)) return;
    warming.current.add(id);
    try {
      const d = await getContact(id);
      if (d) warmed.current.set(id, d);
    } catch {
      // A failed warm is not a failure — the click below will ask again.
    } finally {
      warming.current.delete(id);
    }
  }

  // A warm copy was taken before this write, so handing it to the next open would
  // show the contact as it used to be.
  function forgetWarm(id: string) {
    warmed.current.delete(id);
  }

  function close() {
    setModal(null);
    setDetail(null);
  }

  function closeBatchEdit() {
    setModal(null);
    // The saved rows are no longer the ones that needed fixing, so leaving them
    // ticked invites a second pass over work already done.
    setSelected([]);
  }

  async function openEdit(row: Row) {
    const id = String(row.id);
    setModal({ kind: "edit", id });
    const ready = warmed.current.get(id);
    if (ready) {
      setDetail(ready);
      return;
    }
    setDetail(await getContact(id));
  }

  const [deleteError, setDeleteError] = useState("");
  const [deleting, startDelete] = useTransition();
  const router = useRouter();
  const [, startTransition] = useTransition();
  useNewEntry(() => setModal({ kind: "batch" }));

  function removeSelected(){
    startDelete(async()=>{
      setDeleteError("");
      try{
        const preview=await getContactDeletionPreview(selected);
        if(preview.error||!preview.contacts){setDeleteError(preview.error??"Could not check the selected contacts.");return;}
        if(!confirm(`Every selected ledger is 0. Delete ${preview.contacts.map(row=>row.displayName).join(", ")}? All references will move to Counter and their personal ledgers will be removed. This cannot be undone.`))return;
        const result=await deleteContacts(preview.contacts.map(row=>row.id),true);
        setDeleteError(result.error??"");
        if(!result.error){setSelected([]);warmed.current.clear();router.refresh();}
      }catch{setDeleteError("Could not check or store the deletion. Your selection is preserved; retry when connected.");}
    });
  }

  return (
    <div className="flex h-full flex-col gap-2">
      <PageHeader
        title="Contacts"
        subtitle={selected.length > 0 ? `${selected.length} of ${rows.length} contact(s) selected` : `${rows.length} contact(s)`}
      >
        <button type="button" disabled={!selected.length || deleting} onClick={removeSelected} className="rounded border border-error/30 px-3 py-2 text-sm text-error disabled:opacity-40">{deleting ? "Checking…" : "Delete selected"}</button>
        <button
          type="button"
          onClick={() => setModal({ kind: "batchEdit" })}
          disabled={selected.length === 0}
          aria-label={selected.length === 0 ? "Edit selected contacts" : `Edit ${selected.length} selected contact(s)`}
          title={selected.length === 0 ? "Tick the contacts you want to edit" : `Edit ${selected.length} selected`}
          // Widens to fit the count rather than staying square: the number is
          // the answer to "did it register my ticks", which the icon can't give.
          className={`${iconButtonClass} ${selected.length > 0 ? "w-auto gap-1.5 px-3" : ""}`}
        >
          <Icon name="edit" />
          {selected.length > 0 && <span className="text-sm font-medium tabular-nums">{selected.length}</span>}
        </button>
        <button
          type="button"
          onClick={() => setModal({ kind: "merge" })}
          aria-label="Merge contacts"
          title="Merge duplicate contacts"
          className={iconButtonClass}
        >
          <Icon name="merge" />
        </button>
        <button
          type="button"
          onClick={() => setModal({ kind: "batch" })}
          className={primaryIconButtonClass}
          aria-label="Add contacts"
          title="Add contacts — Alt+N"
        >
          <Icon name="plus" />
        </button>
      </PageHeader>

      {deleteError && <p role="alert" className="text-sm text-error">{deleteError}</p>}
      {/* Ticking is the batch route, a plain click still opens the one row —
          a modified click selects instead of opening (DataTable handles that). */}
      <DataTable
        columns={columns}
        rows={rows}
        idKey="id"
        onRowClick={openEdit}
        onRowIntent={(row) => void warm(String(row.id))}
        selected={selected}
        onSelectedChange={setSelected}
        onBatchEdit={() => setModal({ kind: "batchEdit" })}
        searchPlaceholder="Search contacts…"
      />

      {modal?.kind === "batch" && <ContactBatchAddDialog companyOptions={companyOptions} onClose={() => setModal(null)} onDone={close} />}

      {modal?.kind === "batchEdit" && (
        <ContactsBatchEditDialog
          contactIds={selected}
          companyOptions={companyOptions}
          onClose={() => setModal(null)}
          onDone={closeBatchEdit}
        />
      )}

      {modal?.kind === "edit" && (
        <Dialog title={detail?.displayName ?? "Edit Contact"} onClose={close}>
          {detail ? (
            <ContactEditForm
              companyOptions={companyOptions}
              contactId={modal.id}
              defaults={detail}
              onDone={() => {
                forgetWarm(modal.id);
                close();
              }}
            />
          ) : (
            <p className="text-sm text-steel">Loading…</p>
          )}
        </Dialog>
      )}

      {modal?.kind === "merge" && (
        <MergeContactsDialog onClose={() => setModal(null)} onDone={() => { setModal(null); startTransition(() => router.refresh()); }} />
      )}
    </div>
  );
}
