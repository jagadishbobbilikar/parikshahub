import PDFDocument from "pdfkit";

export interface AdmitCardPdfInput {
  candidateName: string;
  applicationNumber: string;
  centreName: string;
  districtName: string;
  seatNumber: number;
  dayNumber: number;
  shiftNumber: number;
  verificationUrl: string;
  photo: Buffer;
  qrCode: Buffer;
}

export const renderAdmitCardPdf = (
  input: AdmitCardPdfInput
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const document = new PDFDocument({ size: "A4", margin: 48 });
    const chunks: Buffer[] = [];

    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.on("error", reject);
    document.on("end", () => resolve(Buffer.concat(chunks)));

    document
      .fontSize(20)
      .font("Helvetica-Bold")
      .text("ParikshaHub Admit Card", { align: "center" });
    document.moveDown();

    document
      .fontSize(11)
      .font("Helvetica")
      .text(`Candidate: ${input.candidateName}`)
      .text(`Application number: ${input.applicationNumber}`)
      .text(`Examination centre: ${input.centreName}`)
      .text(`District: ${input.districtName}`)
      .text(`Seat number: ${input.seatNumber}`)
      .text(`Exam day: ${input.dayNumber}`)
      .text(`Shift: ${input.shiftNumber}`);

    document.moveDown();
    document.image(input.photo, 48, 260, { fit: [150, 180] });
    document.image(input.qrCode, 380, 270, { fit: [120, 120] });
    document
      .fontSize(8)
      .text(`Verify this card: ${input.verificationUrl}`, 48, 470, {
        width: 500,
      });

    document.end();
  });
