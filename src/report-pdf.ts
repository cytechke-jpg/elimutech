// Server-side PDF of the printable report form. Same data as the on-screen form (buildReportForm); layout only.
import PDFDocument from "pdfkit";

type Form = NonNullable<Awaited<ReturnType<typeof import("./report-form").buildReportForm>>>;
const d = (v: unknown) => (v ? String(v).slice(0, 10) : "");

export function renderReportPdf(f: Form): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 46, info: { Title: `Report form ${f.learner.admission_no}`, Author: f.school.name, Producer: "ElimuTecH" } });
    const parts: Buffer[] = []; doc.on("data", (b: Buffer) => parts.push(b)); doc.on("end", () => resolve(Buffer.concat(parts))); doc.on("error", reject);
    const W = doc.page.width - 92;
    doc.font("Helvetica-Bold").fontSize(17).text(f.school.name, { align: "center" });
    doc.font("Helvetica").fontSize(10).fillColor("#444").text(`${f.school.county ?? ""}  ·  Learner progress report form`, { align: "center" }).fillColor("#000").moveDown(0.8);
    doc.font("Helvetica-Bold").fontSize(11).text(`${f.learner.first_name} ${f.learner.last_name}`, { continued: true }).font("Helvetica").text(`   Adm. ${f.learner.admission_no}${f.class ? `   ${f.class.grade} ${f.class.stream}` : ""}`);
    doc.text(`${f.term.name} ${f.term.year}   (${d(f.term.starts_on)} to ${d(f.term.ends_on)})`).moveDown(0.6);
    const cols = [W * 0.34, W * 0.1, W * 0.14, W * 0.12, W * 0.3], head = ["Learning area", "Scored", "Average %", "Level", "Exams"];
    const row = (cells: string[], bold = false) => {
      const y0 = doc.y; let x = 46; const hts = cells.map((t, i) => doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(9).heightOfString(t, { width: cols[i] - 6 })), h = Math.max(...hts) + 6;
      if (y0 + h > doc.page.height - 70) { doc.addPage(); return row(cells, bold); }
      cells.forEach((t, i) => { doc.text(t, x + 2, y0 + 3, { width: cols[i] - 6 }); x += cols[i]; });
      doc.moveTo(46, y0 + h).lineTo(46 + W, y0 + h).lineWidth(0.4).strokeColor("#999").stroke().strokeColor("#000"); doc.y = y0 + h;
    };
    row(head, true);
    for (const s of f.subjects) row([s.area_en, String(s.scored), s.mean_pct === null ? "Not assessed" : String(s.mean_pct), s.level ?? "—", s.exams.map((e: any) => `${e.title}: ${e.state === "scored" ? `${e.score}/${e.out_of}` : String(e.state).replace(/_/g, " ")}`).join("; ")]);
    doc.x = 46;
    if (!f.subjects.length) doc.font("Helvetica").fontSize(9).text("No published exam results for this term yet.");
    doc.x = 46; doc.moveDown(0.8).font("Helvetica-Bold").fontSize(10).text("Attendance", 46, doc.y, { width: W }).font("Helvetica").fontSize(9).text(Object.keys(f.attendance).length ? Object.entries(f.attendance).map(([k, n]) => `${k}: ${n}`).join("   ") : "No attendance recorded for this term.");
    if (f.position) doc.moveDown(0.5).font("Helvetica-Bold").fontSize(10).text(`Class position: ${f.position.rank} of ${f.position.of}`, 46, doc.y);
    doc.moveDown(0.6).font("Helvetica-Bold").fontSize(10).text("Class teacher's remark", 46, doc.y, { width: W }).font("Helvetica").fontSize(9).text(f.teacher_summary || "No remark has been published for this term.", 46, doc.y, { width: W });
    doc.moveDown(0.8).font("Helvetica").fontSize(8).fillColor("#444"); for (const n of f.notes) doc.text(`• ${n}`, 46, doc.y, { width: W }); doc.fillColor("#000").moveDown(1.2);
    const gap = W / f.signoff.length; const y = doc.y + 14; f.signoff.forEach((s: string, i: number) => { const x = 46 + i * gap; doc.moveTo(x, y).lineTo(x + gap - 14, y).lineWidth(0.5).stroke(); doc.fontSize(8).text(s, x, y + 3, { width: gap - 14 }); });
    doc.end();
  });
}
