/**
 * End-to-end checks for the Designer Work import.
 *
 *   npm run crm:test-designer-work                     # everything, with a made-up workbook
 *   npm run crm:test-designer-work -- import           # one part: parse | import | developer
 *   npm run crm:test-designer-work -- file=<path>      # structure and repeat import of a workbook file
 *
 * SAFETY — like the other suites: refuses to start with DATABASE_URL or VERCEL
 * set, uses only ./.data/pglite (run it in a throwaway copy after
 * `npm run db:migrate && npm run db:seed`), and blocks all network requests.
 * The built-in workbook is invented; no real client or person is in it.
 */
import { readFileSync } from "node:fs";
import Module from "node:module";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

if (process.env.DATABASE_URL || process.env.VERCEL) {
  console.error("Refusing to run: DATABASE_URL/VERCEL is set. This test only runs against the local embedded database.");
  process.exit(2);
}
delete process.env.RESEND_API_KEY;
delete process.env.BLOB_READ_WRITE_TOKEN;

const resolver = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const resolveFilename = resolver._resolveFilename;
resolver._resolveFilename = function (this: unknown, request: string, ...rest: unknown[]) {
  return resolveFilename.call(this, request === "next/navigation" ? "next/dist/client/components/navigation.react-server" : request, ...rest);
};
const outbound: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  outbound.push(String(input));
  throw new Error("Blocked outbound request in test");
}) as typeof fetch;

/* ------------------------------------------------ a small .xlsx writer */

type C = string | { v?: string; l?: string; date?: string; formula?: string };
type SheetSpec = { name: string; rows: Record<string, C>[] };
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const serial = (iso: string) => (Date.parse(`${iso}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000;

function zip(files: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const packed = deflateRawSync(data);
    const n = Buffer.from(name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc32(data), 14);
    h.writeUInt32LE(packed.length, 18);
    h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc32(data), 16);
    c.writeUInt32LE(packed.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(at, 42);
    local.push(h, n, packed);
    central.push(c, n);
    at += 30 + n.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, dir, end]);
}

function workbook(sheets: SheetSpec[]): Buffer {
  const strings: string[] = [];
  const files: Record<string, string> = {
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="m" xmlns:r="r"><workbookPr/><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    "xl/styles.xml": `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd mm yy"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`,
  };
  sheets.forEach((s, i) => {
    const rels: string[] = [];
    const links: string[] = [];
    const rows = s.rows.map((r, n) => {
      const cells = Object.entries(r).map(([col, raw]) => {
        const c = typeof raw === "string" ? { v: raw } : raw;
        const ref = `${col}${n + 1}`;
        if (c.l) links.push(`<hyperlink r:id="rId${rels.push(`<Relationship Id="rId${rels.length + 1}" Target="${esc(c.l)}" TargetMode="External"/>`)}" ref="${ref}"/>`);
        if (c.date) return `<c r="${ref}" s="1"><v>${serial(c.date)}</v></c>`;
        if (c.formula) return `<c r="${ref}" t="str"><f>${esc(c.formula)}</f><v>${esc(c.v ?? "")}</v></c>`;
        return c.v === undefined ? `<c r="${ref}"/>` : `<c r="${ref}" t="s"><v>${strings.push(c.v) - 1}</v></c>`;
      });
      return `<row r="${n + 1}">${cells.join("")}</row>`;
    });
    files[`xl/worksheets/sheet${i + 1}.xml`] = `<?xml version="1.0"?><worksheet xmlns:r="r"><cols><col min="1" max="2"/></cols><sheetData>${rows.join("")}</sheetData><hyperlinks>${links.join("")}</hyperlinks></worksheet>`;
    files[`xl/worksheets/_rels/sheet${i + 1}.xml.rels`] = `<Relationships>${rels.join("")}</Relationships>`;
  });
  // Split across rich-text runs, as Google Sheets writes partly formatted cells.
  files["xl/sharedStrings.xml"] = `<sst>${strings.map((x) => (x.length > 6 ? `<si><r><t xml:space="preserve">${esc(x.slice(0, 3))}</t></r><r><rPr><b/></rPr><t xml:space="preserve">${esc(x.slice(3))}</t></r></si>` : `<si><t>${esc(x)}</t></si>`)).join("")}</sst>`;
  return zip(files);
}

const drive = (id: string) => `https://drive.example.com/drive/folders/${id}?usp=drive_link&x=1`;
const HEAD = { A: "DATE", B: "TASK", C: "WORK STATUS", D: "APPROVAL STATUS" };

/** The real workbook's shapes, with invented names. */
const sample = (): SheetSpec[] => [
  {
    name: "Mining",
    rows: [
      { ...HEAD, E: "Acme Gold", F: "drive link", G: "Birch metals", H: "drive link", I: "Cobalt Co", K: "Dune" },
      {},
      { A: { date: "2026-10-13" }, E: "asha", F: { v: "13 Oct", l: drive("a1") }, G: "bela, asha", H: { v: "13 10 Birch Email Template", l: drive("b1") }, I: "bela", J: { v: "cobalt 13/10/26", l: drive("c1") } },
      { A: { date: "2026-10-14" }, E: "asha", F: { v: "Acme Posts", l: drive("a2") }, G: "bela", H: { date: "2026-10-14", l: drive("b2") }, K: "asha", L: { v: "8 Dec", l: drive("d0") } },
      { A: "NOVEMBER" },
      { A: { date: "2026-11-02" }, E: "asha", F: { v: "Acme Posts 2/11/26", l: drive("a3") }, G: "zed", H: { v: "2 11", l: drive("b3") }, J: { v: "cobalt 2 11", l: drive("c2") } },
      { A: { date: "2026-11-03" }, E: "asha", G: "bela", H: { v: "birch 3 11 approved.jpg", l: drive("b4") }, I: "asha", J: "Working on the Cobalt report" },
      { A: { date: "2026-11-04" }, K: "asha", L: { v: "4 Nov", l: drive("dup") } },
    ],
  },
  { name: "He Capitals", rows: [{ ...HEAD, E: "Elm", F: "link", G: "DUNE", H: "drive link" }, { A: { date: "2026-11-04" }, E: "chris", F: { v: "Elm deck", formula: 'HYPERLINK("https://design.example.com/x","Elm deck")' }, G: "asha", H: { v: "4 Nov", l: drive("dup") } }] },
  { name: "midis", rows: [{ ...HEAD, E: "Fern", F: "drive link" }, { A: { date: "2026-11-05" }, E: "bela", F: { v: "bad link 5 11", l: "javascript:alert(1)" } }] },
  { name: "Reports", rows: [{ A: "Acme Gold Inc.", B: "Completed" }] },
  { name: "Article", rows: [{ A: "Unknown Client" }] },
  { name: "TASK LIST", rows: [{ A: "Asha", B: "Bela" }, { A: "acme p", B: "posts" }] },
];

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => a.startsWith("file="))?.slice(5);
  const parts = args.filter((a) => !a.includes("="));
  const runs = (p: string) => (file ? p === "file" : !parts.length ? p !== "file" : parts.includes(p));

  const { and, eq, inArray, like, ne } = await import("drizzle-orm");
  const { closeDb, db } = await import("@/crm/db");
  const S = await import("@/crm/db/schema");
  const { ALL_PERMISSIONS } = await import("@/crm/auth/permissions");
  const { ForbiddenError } = await import("@/crm/auth/dal");
  const { AppError } = await import("@/crm/lib/actions");
  const { createEmployeeWithAccount } = await import("@/crm/services/accounts");
  const { readWorkbook, WorkbookError } = await import("@/crm/integrations/design-sheet/xlsx");
  const { extractEntries, referenceRows, workTypeOf, datesIn, isEmptyTitle } = await import("@/crm/integrations/design-sheet/parse");
  const D = await import("@/crm/integrations/design-sheet/service");
  type Viewer = import("@/crm/auth/dal").Viewer;
  type Plan = import("@/crm/integrations/design-sheet/plan").Plan;

  let passed = 0;
  const failures: string[] = [];
  const check = (name: string, cond: unknown, extra?: unknown) => {
    if (cond) passed++;
    else failures.push(`${name}${extra !== undefined ? ` — got ${JSON.stringify(extra)?.slice(0, 600)}` : ""}`);
    console.log(`${cond ? "  ok  " : " FAIL "} ${name}`);
  };
  const section = (t: string) => console.log(`\n${t}`);
  const rejection = async (p: Promise<unknown>, cls: new (...a: never[]) => Error): Promise<Error | null> => p.then(() => null, (e) => (e instanceof cls ? e : null));

  const run = Date.now().toString(36);
  const deps = await db.select().from(S.departments);
  const dep = (code: string) => deps.find((d) => d.code === code)!.id;
  let made = 0;
  const mk = async (first: string, roleKey: string, code: string) => {
    const c = await createEmployeeWithAccount({ email: `${first.toLowerCase()}.${run}.${++made}@qa.midis-crm.internal`, firstName: first, lastName: "Tester", roleKey, managerId: null, joiningDate: "2026-01-01" }, null);
    await db.update(S.users).set({ status: "active" }).where(eq(S.users.id, c.userId));
    await db.update(S.employees).set({ departmentId: dep(code) }).where(eq(S.employees.id, c.employeeId));
    return c;
  };
  const viewerFor = async (userId: string): Promise<Viewer> => {
    const u = (await db.query.users.findFirst({ where: eq(S.users.id, userId) }))!;
    const role = (await db.query.roles.findFirst({ where: eq(S.roles.id, u.roleId) }))!;
    const perms = await db.select({ key: S.rolePermissions.permissionKey }).from(S.rolePermissions).where(eq(S.rolePermissions.roleId, u.roleId));
    const e = (await db.query.employees.findFirst({ where: eq(S.employees.userId, userId) }))!;
    return { userId, sessionId: "test", email: u.email, role: { id: role.id, key: role.key, name: role.name }, permissions: new Set(role.key === "super_admin" ? ALL_PERMISSIONS : (perms.map((p) => p.key) as typeof ALL_PERMISSIONS)), theme: "system", employee: { id: e.id, firstName: e.firstName, lastName: e.lastName, fullName: `${e.firstName} ${e.lastName}`, employeeCode: e.employeeCode, photoFileId: null, departmentId: e.departmentId, managerId: e.managerId } };
  };
  const upload = (v: Viewer, bytes: Buffer, name = "design.xlsx") => D.uploadWorkbook(v, { name, size: bytes.length, bytes: async () => new Uint8Array(bytes).buffer as ArrayBuffer });
  const preview = (v: Viewer) => D.previewWorkbook(v);
  const latest = async () => (await db.query.designSheetRuns.findFirst({ orderBy: (t, o) => o.desc(t.createdAt) }))!;
  const counts = async () => ({ projects: (await db.select().from(S.projects)).length, tasks: (await db.select().from(S.tasks)).length, comments: (await db.select().from(S.taskComments)).length });

  /* ================================================================ parse */
  if (runs("parse")) {
    section("Reading the workbook");
    const wb = readWorkbook(workbook(sample()));
    const es = extractEntries(wb);
    const at = (sheet: string, cell: string) => es.find((e) => e.sheet === sheet && e.cell === cell)!;
    check("all six sheets are read in order", wb.map((s) => s.name).join() === "Mining,He Capitals,midis,Reports,Article,TASK LIST");
    check("rich-text runs are joined", wb[0]!.rows[0]!.c[5]!.v === "Acme Gold");
    check("a date cell with a link keeps both, shown in its own format", at("Mining", "G4, H4").work === "14 10 26" && at("Mining", "G4, H4").links[0] === drive("b2"), at("Mining", "G4, H4"));
    check("links keep their & and query string", at("Mining", "E3, F3").links[0] === drive("a1"));
    check("HYPERLINK formulas count as links", at("He Capitals", "E2, F2").links[0] === "https://design.example.com/x");
    check("a javascript: link is dropped", at("midis", "E2, F2").links.length === 0);
    check("several designers in one cell are split", at("Mining", "G3, H3").designers.join() === "bela,asha");
    check("an unheaded column belongs to the client before it", at("Mining", "I3, J3").client === "Cobalt Co" && at("Mining", "I3, J3").work === "cobalt 13/10/26");
    check("month labels and blank rows give no entries", !es.some((e) => e.cell.endsWith("5") && e.sheet === "Mining"));
    check("work without a designer, and a designer without work, are flagged with their cells", at("Mining", "J6").issues[0]?.code === "no_designer" && at("Mining", "E7").issues[0]?.code === "no_details");
    check("a date in the cell that contradicts the row is flagged", at("Mining", "K4, L4").issues[0]?.code === "date_mismatch");
    check("“approved” in a file name is only noted", at("Mining", "G7, H7").notes.some((n) => /approved/.test(n)) && !at("Mining", "G7, H7").issues.length);
    check("the kind of work is recognised; dates and client names aren't work", workTypeOf("13 10 Birch Email Template", "Birch metals") === "email template" && workTypeOf("redfern 22 12", "Red fern") === null && workTypeOf("Magazine", "MAGAZINE") === null);
    check("dates: “18 Deck”, “3 12.mp4”, “14/12/26”; not “(11).jpg” or “2112.jpg”", datesIn("18 Deck")[0]?.month === 12 && datesIn("x 3 12.mp4")[0]?.day === 3 && datesIn("14/12/26")[0]?.month === 12 && !datesIn("x (11).jpg").length && !datesIn("x 2112.jpg").length);
    check("a designer's name or a date isn't a title", isEmptyTitle("asha", ["asha"]) && isEmptyTitle("Asha 13 Oct", ["asha"]) && !isEmptyTitle("Acme Posts", ["asha"]));
    const ref = referenceRows(wb[3]!, es);
    check("Reports, Article and TASK LIST give reference rows, never entries", ref[0]?.matches[0] === "Acme Gold" && ref[0]?.status === "Completed" && !es.some((e) => ["Reports", "Article", "TASK LIST"].includes(e.sheet)) && referenceRows(wb[5]!, es)[0]?.heading === "Asha");
    const bad = (b: Buffer) => { try { readWorkbook(b); return null; } catch (e) { return e instanceof WorkbookError ? e : null; } };
    check("text, truncated and non-workbook files are refused with a message", bad(Buffer.from("a,b")) && bad(workbook(sample()).subarray(0, 3000)) && bad(zip({ "x.txt": "hi" })));
    check("a workbook that unpacks to a huge size is refused", bad(zip({ "xl/workbook.xml": '<sheet name="a" r:id="r"/>', "xl/_rels/workbook.xml.rels": '<Relationship Id="r" Target="s.xml"/>', "xl/s.xml": " ".repeat(61 * 1024 * 1024) })));
    check("a document type declaration is refused", bad(zip({ "xl/workbook.xml": "<!DOCTYPE x []><workbook/>", "xl/_rels/workbook.xml.rels": "<a/>" })));
  }

  /* ================================================================ import */
  if (runs("import")) {
    const admin = await viewerFor((await mk("Sana", "super_admin", "LEAD")).userId);
    const asha = await mk("Asha", "employee", "DES");
    const bela = await mk("Bela", "employee", "DES");
    const chris1 = await mk("Chris", "employee", "DES");
    const second = await createEmployeeWithAccount({ email: `chris2.${run}@qa.midis-crm.internal`, firstName: "Chris", lastName: "Other", roleKey: "employee", managerId: null, joiningDate: "2026-01-01" }, null);
    const others = await Promise.all((await Promise.all([mk("Hana", "hr", "HR"), mk("Mira", "manager", "DES"), mk("Finn", "finance", "FIN"), mk("Eli", "employee", "DES")])).map((x) => viewerFor(x.userId)));

    section("Permissions");
    const book = workbook(sample());
    for (const v of others) {
      const tries: Promise<unknown>[] = [upload(v, book), preview(v), D.removeWorkbook(v), D.importWorkbook(v, second.employeeId), D.mapPerson(v, "asha", "ignore"), D.mapClient(v, "elm", "ignore"), D.decideEntry(v, "x", { action: "ignore" }), D.designOverview(v)];
      check(`${v.role.key}: upload, preview, remove, import, mapping, decisions and viewing are refused`, (await Promise.all(tries.map((t) => rejection(t, ForbiddenError)))).every(Boolean));
    }
    check("nothing was stored by refused attempts", !(await db.select().from(S.designSheetUploads)).length);

    section("Upload and preview");
    check("a .csv is refused", await rejection(upload(admin, book, "x.csv"), AppError));
    check("a workbook without the designer sheets is refused", await rejection(upload(admin, workbook([{ name: "Other", rows: [{ A: "x" }] }])), AppError));
    // Already in the CRM: a project with a client's exact name, and a task mentioning one of the links.
    const [elm] = await db.insert(S.projects).values({ name: "Elm", code: `ELM-${run}` }).returning();
    const [manual] = await db.insert(S.tasks).values({ title: "Entered by hand", projectId: elm!.id, description: `See ${drive("c1")}` }).returning();
    const before = await counts();
    await upload(admin, book);
    let p: Plan = (await preview(admin)).plan;
    const e = (sheet: string, cell: string) => p.entries.find((x) => x.sheet === sheet && x.cell === cell)!;
    const codes = (sheet: string, cell: string) => e(sheet, cell).issues.map((i) => i.code).join();
    check("a preview writes no projects, tasks or comments", JSON.stringify(await counts()) === JSON.stringify(before));
    check("a name with one match is mapped; the match is by first name", p.people.find((x) => x.key === "asha")?.employeeId === asha.employeeId);
    check("an unknown name is flagged", codes("Mining", "G6, H6") === "unknown_designer");
    check("a name two employees share is flagged as ambiguous, not guessed", codes("He Capitals", "E2, F2").includes("ambiguous_designer"), codes("He Capitals", "E2, F2"));
    check("a client whose exact name is already a project has to be chosen", p.clients.find((c) => c.key === "elm")?.state === "unresolved");
    check("a link already used in the CRM is flagged", codes("Mining", "I3, J3") === "already_in_crm");
    check("the same client, date and link on two sheets is a duplicate, counted once", e("He Capitals", "G2, H2").status === "duplicate" && e("Mining", "K8, L8").status === "new");
    check("date-only work goes to the client's running task", e("Mining", "E3, F3").taskTitle === "Acme Gold – design work", e("Mining", "E3, F3").taskTitle);
    check("named work gets its own task, and repeats join it", e("Mining", "E4, F4").createsTask && e("Mining", "E4, F4").taskTitle === "Acme Posts" && !e("Mining", "E6, F6").createsTask && e("Mining", "E6, F6").taskKey === e("Mining", "E4, F4").taskKey);
    const running = p.tasks.find((t) => t.key === "birchmetals|running");
    check("one designer throughout is the assignee; several leave it unassigned", p.tasks.find((t) => t.key === "acmegold|running")?.assigneeId === asha.employeeId && p.tasks.find((t) => t.key.startsWith("birchmetals|type"))?.assigneeId === null && running?.assigneeId === bela.employeeId);
    check("no task title is only a name or a date", p.tasks.every((t) => !isEmptyTitle(t.title, ["asha", "bela", "chris", "zed"])), p.tasks.map((t) => t.title));

    section("Decisions");
    const ref = (sheet: string, cell: string) => e(sheet, cell).ref;
    const plan = async () => (p = (await latest()).plan as Plan);
    check("a designer's name is refused as a task title", await rejection(D.decideEntry(admin, ref("Mining", "E7"), { action: "task", title: "Asha" }), AppError));
    check("another client's planned task is refused as a target", await rejection(D.decideEntry(admin, ref("Mining", "E7"), { action: "update", target: "birchmetals|running" }), AppError));
    await D.decideEntry(admin, ref("Mining", "E7"), { action: "task", title: "Acme brochure" });
    await D.decideEntry(admin, ref("Mining", "J6"), { action: "update", target: `id:${manual!.id}`, employeeId: bela.employeeId });
    await D.decideEntry(admin, ref("Mining", "K4, L4"), { action: "ignore" });
    await D.decideEntry(admin, ref("Mining", "I3, J3"), { action: "ignore" });
    await D.mapPerson(admin, "chris", chris1.employeeId);
    await D.mapClient(admin, "elm", elm!.id);
    await plan();
    check("decisions show at once in a fresh preview", e("Mining", "E7").createsTask && e("Mining", "E7").taskTitle === "Acme brochure" && e("Mining", "J6").taskId === manual!.id && e("Mining", "K4, L4").status === "ignored" && e("He Capitals", "E2, F2").status === "new");
    check("only the unknown designer is left", p.entries.filter((x) => x.status === "unresolved").map((x) => x.cell).join() === "G6, H6", p.entries.filter((x) => x.status === "unresolved").map((x) => [x.cell, x.issues]));

    section("Import");
    const stale = (await latest()).id;
    await upload(admin, book, "same again.xlsx");
    check("replacing the file invalidates the preview, even with the same content", /changed/.test((await rejection(D.importWorkbook(admin, stale), AppError))?.message ?? "") && (await D.designOverview(admin)).current === null);
    check("decisions can't be made on an outdated preview", await rejection(D.mapPerson(admin, "zed", "ignore"), AppError));
    let r = await preview(admin);
    check("decisions survive a re-upload", r.plan.entries.find((x) => x.cell === "E7")?.taskTitle === "Acme brochure");
    await db.insert(S.employees).values({ employeeCode: `Z-${run}`, firstName: "Zed", officialEmail: `zed.${run}@qa.midis-crm.internal`, joiningDate: "2026-01-01" });
    check("a CRM change since the preview is caught", /since the preview/.test((await rejection(D.importWorkbook(admin, r.runId), AppError))?.message ?? "") && JSON.stringify(await counts()) === JSON.stringify(before));
    await db.delete(S.employees).where(eq(S.employees.employeeCode, `Z-${run}`));
    r = await preview(admin);
    const notesBefore = (await db.select().from(S.notifications)).length;
    const emailsBefore = (await db.select().from(S.emailMessages)).length;
    const c = await D.importWorkbook(admin, r.runId);
    const after = await counts();
    check("exactly the previewed projects, tasks and updates are created", after.projects - before.projects === c.projectsToCreate && after.tasks - before.tasks === c.tasksToCreate && after.comments - before.comments === c.new, { c, before, after });
    check("the unresolved entry is left out", !(await db.select().from(S.taskComments).where(like(S.taskComments.body, `%${drive("b3")}%`))).length);
    const upd = (await db.select().from(S.taskComments).where(like(S.taskComments.body, `%${drive("b1")}%`)))[0]!;
    check("an update keeps its date, all designers, the text, the link and the source cell", ["13 Oct 2026", "Bela Tester, Asha Tester", "13 10 Birch Email Template", drive("b1"), "G3, H3"].every((t) => upd.body.includes(t)) && upd.createdAt.toISOString().startsWith("2026-10-13"), upd.body);
    const created = await db.select().from(S.tasks).where(ne(S.tasks.id, manual!.id));
    check("no task is completed or approved by the import", created.every((t) => t.status === "in_progress" && !t.completedAt && t.progress === 0));
    const birch = (await db.query.projects.findFirst({ where: eq(S.projects.name, "Birch metals – Design") }))!;
    check("designers become members of the project, in the Design department", (await db.select().from(S.projectMembers).where(eq(S.projectMembers.projectId, birch.id))).length === 2 && birch.departmentId === dep("DES"));
    check("the linked project is used, not a second one", (await db.select().from(S.projects).where(like(S.projects.name, "Elm%"))).length === 1);
    check("no notification or email", (await db.select().from(S.notifications)).length === notesBefore && (await db.select().from(S.emailMessages)).length === emailsBefore);
    check("the same preview can't be imported twice", await rejection(D.importWorkbook(admin, r.runId), AppError));

    section("Repeat imports and changes");
    await upload(admin, book);
    r = await preview(admin);
    check("the same workbook again: nothing new or changed", r.plan.counts.new === 0 && r.plan.counts.changed === 0 && r.plan.counts.unchanged === c.new, r.plan.counts);
    check("…and there's nothing to import", await rejection(D.importWorkbook(admin, r.runId), AppError));
    // Rows inserted, a column added, text corrected, a date corrected, a heading renamed, an entry removed, a new entry.
    const v2 = sample();
    const m = v2[0]!.rows;
    m.splice(1, 0, { A: "OCTOBER" });
    m[3]!.F = { v: "13 Oct banner", l: drive("a1") }; // changed text (row 3 → 4)
    delete m[4]!.E; delete m[4]!.F; // “Acme Posts” 14 Oct removed
    m[0]!.G = "Birch Metals Ltd"; // heading renamed
    m.push({ A: { date: "2026-11-09" }, E: "asha", F: { v: "9 Nov", l: drive("a9") }, G: "bela", H: { v: "9 11", l: drive("b9") } });
    const v2book = workbook(v2);
    await upload(admin, v2book);
    p = (await preview(admin)).plan;
    const find = (link: string) => p.entries.find((x) => x.links.includes(drive(link)))!;
    check("moved rows are still recognised", find("b4").status === "unchanged" && find("c2").status === "unchanged", [find("b4").status, find("c2").status]);
    check("a corrected cell is “changed”, with its earlier values", find("a1").status === "changed" && find("a1").before?.work === "13 Oct", find("a1"));
    check("a renamed client heading keeps its project and tasks", find("b1").status === "unchanged" && find("b9").status === "new" && !!find("b9").taskId && find("b9").taskId === find("b2").taskId, find("b9"));
    check("…and doesn't propose a second project", p.counts.projectsToCreate === 0, p.clients);
    check("an entry that disappeared is only reported", p.missing.some((x) => x.work === "Acme Posts"), p.missing);
    const postsTask = (await db.query.tasks.findFirst({ where: eq(S.tasks.title, "Acme Posts") }))!;
    const a1rec = (await db.query.designSheetRecords.findFirst({ where: eq(S.designSheetRecords.id, find("a1").recordId!) }))!;
    // Someone edits the update and the task in the CRM.
    await db.update(S.taskComments).set({ body: "Edited by a person" }).where(eq(S.taskComments.id, a1rec.commentId!));
    await db.update(S.tasks).set({ title: "Renamed by a person", status: "review" }).where(eq(S.tasks.id, a1rec.taskId!));
    r = await preview(admin);
    p = r.plan;
    check("changed in both places: needs a decision", find("a1").status === "unresolved" && find("a1").issues[0]?.code === "edited_in_crm");
    await D.importWorkbook(admin, r.runId);
    const body = async () => (await db.query.taskComments.findFirst({ where: eq(S.taskComments.id, a1rec.commentId!) }))!.body;
    const t1 = (await db.query.tasks.findFirst({ where: eq(S.tasks.id, a1rec.taskId!) }))!;
    check("without a decision the edited update and the renamed task are untouched", (await body()) === "Edited by a person" && t1.title === "Renamed by a person" && t1.status === "review");
    check("the task of the removed entry is still there, with its update", !!(await db.query.tasks.findFirst({ where: eq(S.tasks.id, postsTask.id) })) && (await db.select().from(S.taskComments).where(like(S.taskComments.body, `%${drive("a2")}%`))).length === 1);
    await preview(admin);
    p = (await latest()).plan as Plan;
    await D.decideEntry(admin, find("a1").ref, { action: "use_sheet" });
    r = { runId: (await latest()).id, plan: (await latest()).plan as Plan };
    await D.importWorkbook(admin, r.runId);
    check("with “use the workbook's version” it is rewritten in place", /13 Oct banner/.test(await body()));
    // Deleted in the CRM.
    const c2rec = (await db.select().from(S.designSheetRecords)).find((x) => x.source.links.includes(drive("b9")))!;
    await db.delete(S.taskComments).where(eq(S.taskComments.id, c2rec.commentId!));
    p = (await preview(admin)).plan;
    check("an update deleted in the CRM isn't added again", find("b9").status === "unchanged" && p.counts.new === 0, [find("b9").status, p.counts]);
    const again = await counts();
    await upload(admin, v2book);
    await preview(admin);
    check("uploads and previews never change tasks or updates", JSON.stringify(await counts()) === JSON.stringify(again));

    section("Original file, removal and audit");
    const cur = (await D.designOverview(admin)).upload!;
    const { readStored } = await import("@/crm/lib/storage");
    check("the stored original is byte for byte the upload", Buffer.from(await new Response((await readStored(cur.blobKey))!).arrayBuffer()).equals(v2book));
    await D.removeWorkbook(admin);
    const o = await D.designOverview(admin);
    check("removal discards the preview and keeps the CRM and the originals", !o.upload && !o.current && o.history.length >= 4 && JSON.stringify(await counts()) === JSON.stringify(again) && !!(await readStored(cur.blobKey)));
    const actions = (await db.select().from(S.auditLogs).where(eq(S.auditLogs.entityId, "design_sheet"))).map((a) => a.action);
    check("uploads, replacements, removals, decisions and imports are audited", ["upload", "replace", "remove", "review", "import"].every((a) => actions.includes(`design_sheet.${a}`)), [...new Set(actions)]);
    check("each created task has its own audit entry", (await db.select().from(S.auditLogs).where(and(eq(S.auditLogs.action, "task.import"), inArray(S.auditLogs.entityId, created.map((t) => t.id))))).length === created.length);
  }

  /* ================================================================ developer import */
  if (runs("developer")) {
    section("The Development sheet import is unaffected");
    const V = await import("@/crm/integrations/dev-sheet/admin");
    const admin = await viewerFor((await mk("Tara", "super_admin", "LEAD")).userId);
    await db.update(S.employees).set({ employmentStatus: "exited" }).where(eq(S.employees.firstName, "Asha"));
    await mk("Devi", "employee", "DEV");
    await mk("Asha", "employee", "DES");
    const csv = (rows: string[][]) => { const b = Buffer.from(rows.map((x) => x.join(",")).join("\r\n")); return { name: "x.csv", type: "text/csv", size: b.length, bytes: async () => new Uint8Array(b).buffer as ArrayBuffer }; };
    const cols = ["Project Name", "Project URL", "Frontend Developer", "Backend Developer", "Environment Status", "Development Status"];
    // “Acme Gold” is also a client in the designer workbook.
    await V.stageUpload(admin, "all_website", csv([cols, ["Acme Gold", "https://acme.example", "Devi Tester", "", "Live", "Ongoing"]]));
    await V.stageUpload(admin, "client_reviewed", csv([cols, ["Acme Gold", "", "Devi Tester", "", "", ""]]));
    await V.stageUpload(admin, "daily_work_update", csv([["Date", "Project Name", "Start Date", "End Date", "Project URL", "Frontend Developer", "Backend Developer", "Daily Task / Deliverable", "Priority", "Status"], ["13-Oct-2026", "Acme Gold", "13-Oct-2026", "", "", "Devi Tester", "", "Home page", "High", "Ongoing"]]));
    const pending = await V.previewImport(admin);
    const state = async () => JSON.stringify([await db.select().from(S.sheetSyncUploads), await db.select().from(S.sheetSyncRuns), await db.select().from(S.sheetSyncRecords), await db.select().from(S.sheetSyncAliases)]);
    const was = await state();
    await upload(admin, workbook(sample()));
    const r = await preview(admin);
    for (const x of r.plan.people.filter((q) => q.state === "unresolved")) await D.mapPerson(admin, x.key, "ignore");
    await D.importWorkbook(admin, (await latest()).id);
    await D.removeWorkbook(admin);
    check("a designer upload, preview, import and removal leave every developer-import row as it was", (await state()) === was);
    const done = pending.ok ? await V.runImport(admin, pending.runId) : null;
    check("the developer preview made before it still imports, with the same result", !!done?.ok && pending.ok && done.counts.projectsCreated === 1 && done.counts.tasksCreated === pending.counts.tasksCreated && done.counts.updatesAdded === pending.counts.updatesAdded && done.counts.review === pending.counts.review, { pending, done });
    const next = await V.previewImport(admin);
    check("a repeat developer preview proposes nothing new", next.ok && next.counts.projectsCreated === 0 && next.counts.tasksCreated === 0 && next.counts.updatesAdded === 0, next);
  }

  /* ================================================================ a workbook file */
  if (runs("file")) {
    section("Workbook file");
    const bytes = readFileSync(file!);
    // Count links independently of the importer: straight from the XML of each sheet.
    let raw = 0;
    let dir = bytes.readUInt32LE(bytes.length - 6);
    while (dir + 46 <= bytes.length && bytes.readUInt32LE(dir) === 0x02014b50) {
      const [size, n, x, k, from] = [bytes.readUInt32LE(dir + 20), bytes.readUInt16LE(dir + 28), bytes.readUInt16LE(dir + 30), bytes.readUInt16LE(dir + 32), bytes.readUInt32LE(dir + 42)];
      if (/worksheets\/sheet\d+\.xml$/.test(bytes.toString("utf8", dir + 46, dir + 46 + n))) {
        const start = from + 30 + bytes.readUInt16LE(from + 26) + bytes.readUInt16LE(from + 28);
        const part = bytes.subarray(start, start + size);
        raw += ((bytes.readUInt16LE(dir + 10) === 8 ? inflateRawSync(part) : part).toString("utf8").match(/<hyperlink /g) ?? []).length;
      }
      dir += 46 + n + x + k;
    }
    const wb = readWorkbook(bytes);
    const es = extractEntries(wb);
    const inCells = wb.flatMap((s) => s.rows.flatMap((x) => Object.values(x.c).filter((c) => c.l))).length;
    const cellLinks = wb.flatMap((s) => s.rows.flatMap((x) => Object.values(x.c).flatMap((c) => (c.l ? [c.l] : []))));
    const kept = new Set(es.flatMap((x) => x.links));
    check(`every embedded link is kept (${raw} in the file)`, raw === inCells && cellLinks.every((l) => kept.has(l)), { raw, inCells });
    const admin = await viewerFor((await mk("Uma", "super_admin", "LEAD")).userId);
    for (const name of new Set(es.flatMap((x) => x.designers.map((d) => d.toLowerCase())))) await mk(name[0]!.toUpperCase() + name.slice(1), "employee", "DES");
    const before = await counts();
    await upload(admin, bytes);
    const r = await preview(admin);
    console.log("  preview:", JSON.stringify(r.plan.counts));
    const started = Date.now();
    const c = await D.importWorkbook(admin, r.runId);
    console.log(`  import took ${Date.now() - started} ms`);
    const after = await counts();
    check("the import creates exactly what was previewed", after.comments - before.comments === c.new && after.tasks - before.tasks === c.tasksToCreate && after.projects - before.projects === c.projectsToCreate, { c, after });
    const bodies = (await db.select({ b: S.taskComments.body }).from(S.taskComments)).map((x) => x.b).join("\n");
    check("every link of an imported entry is in the CRM", r.plan.entries.filter((x) => x.status === "new").every((x) => x.links.every((l) => bodies.includes(l))));
    await upload(admin, bytes);
    const again = (await preview(admin)).plan.counts;
    check("uploading the same file again proposes nothing new", again.new === 0 && again.changed === 0 && again.unchanged === c.new && again.unresolved === c.unresolved, again);
  }

  check("no outbound network request was attempted", outbound.length === 0, outbound);
  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log(`  FAILED: ${f}`);
  await closeDb();
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
