# Designer workbook → CRM (XLSX import)

**CRM → Settings → Integrations → Designer Work** (Super Admin only) brings the
designer workbook into **Tasks & Projects**. It is separate from the
Development sheet import (`07-dev-sheet-csv-import.md`): own tables
(`design_sheet_*`, migration 0014), own code
(`src/crm/integrations/design-sheet/`). One-way; nothing in the CRM is deleted
and no notifications are sent. Keep the workbook out of Git (`/sample-data/` is
ignored).

## Steps

1. In Google Sheets: **File → Download → Microsoft Excel (.xlsx)**, then upload
   it (up to 4 MB). The original is kept privately and stays downloadable.
2. **Preview import**. Nothing is written to projects or tasks.
3. Settle designers, clients and entries marked *To resolve*. Each decision
   updates the preview.
4. **Import previewed changes**. All or nothing. Refused if the workbook,
   decisions or relevant CRM data changed since the preview. Unresolved entries
   are left out and can be imported later.

## Mapping

| Workbook | CRM |
|---|---|
| Client heading (E onward) in *Mining*, *He Capitals*, *midis* | A project, by default new: “<client> – Design”. If a project has the client's exact name, you choose. |
| Designer names | Employees, by full or first name. Unknown or shared names must be chosen. |
| One client on one date | One dated update (task comment) with designers, text, links and source cell. |
| Text naming the work (“… Posts”, “… Mail Template”) | A task for that kind of work; repeats are added to it. |
| Text with only dates, client or file names | The client's running “<client> – design work” task. |
| Columns B–D | Kept as text in the update. They describe the whole row, so they never set a status. |
| *Reports*, *Article*, *TASK LIST* | Shown for reference; never imported. |

New tasks are “In progress”: completion and approval are never inferred. A task
is assigned only if one designer did all its imported work.

## Repeat imports

An entry is recognised by sheet, client and date, or by its content if the row,
date or heading was corrected. A changed entry rewrites only its own update;
if someone edited that update in the CRM, you choose which to keep. Task titles,
status and assignees are never changed after creation. Updates deleted in the
CRM are not added again, and entries that disappear from the workbook are only
listed.

An .xlsx cell holds one link. Where a Google Sheets cell had several file chips,
the download keeps only one; such cells are noted in the preview.

## Tests

In a throwaway copy with a fresh database: `npm run crm:test-designer-work`.
