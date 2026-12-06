import { createHash } from "node:crypto";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "../config/database";
import {
  ensureAnswerSheetsBucket,
  getAnswerSheetsBucket,
  getObjectStorageClient,
} from "../config/object-storage";
import { createCandidateAccessToken } from "../services/candidate-access-token";
import {
  createAnswerKeyVersion,
  createNormalizationVersion,
  type AnswerKeyQuestionInput,
} from "../services/scenario10.service";
import { calculateCohortStatistics } from "../services/scenario10-normalization";

const KEY_V1_REASON = "Scenario 10 demo: initial answer key";
const KEY_V2_REASON =
  "Scenario 10 demo: three answer changes and one dropped question";
const NORMALIZATION_V1_REASON =
  "Scenario 10 demo: computed baseline cohort statistics";
const NORMALIZATION_V2_REASON =
  "Scenario 10 demo: computed revised cohort statistics";

const demoAnswerSeeds: Array<Record<string, string>> = [
  { "1": "A", "2": "B", "3": "C", "4": "D", "5": "A" },
  { "1": "B", "2": "C", "3": "A", "4": "B", "5": "B" },
  { "1": "A", "2": "C", "3": "A", "5": "A" },
];
const demoAnswers = demoAnswerSeeds.map((answers, index) => {
  const completedAnswers = { ...answers };
  const lastCorrectQuestion = [55, 50, 53][index];
  for (let questionNumber = 6; questionNumber <= lastCorrectQuestion; questionNumber += 1) {
    completedAnswers[String(questionNumber)] = "A";
  }
  return completedAnswers;
});

const answerQuestions = (revised: boolean): AnswerKeyQuestionInput[] =>
  Array.from({ length: 150 }, (_, index) => {
    const questionNumber = index + 1;
    if (revised && questionNumber === 4) {
      return { questionNumber, acceptedAnswers: [], isDropped: true };
    }

    const initialAnswer =
      questionNumber === 1
        ? "A"
        : questionNumber === 2
          ? "B"
          : questionNumber === 3
            ? "C"
            : questionNumber === 4
              ? "D"
              : "A";
    const revisedAnswer =
      questionNumber === 1
        ? "B"
        : questionNumber === 2
          ? "C"
          : questionNumber === 3
            ? "A"
            : initialAnswer;
    return {
      questionNumber,
      acceptedAnswers: [revised ? revisedAnswer : initialAnswer],
      isDropped: false,
    };
  });

const getOrCreateKeyVersion = async (
  examSessionId: string,
  revisionReason: string,
  questions: AnswerKeyQuestionInput[]
) => {
  const existing = await prisma.answerKeyVersion.findFirst({
    where: { examSessionId, revisionReason },
  });
  if (existing) {
    return existing;
  }
  return createAnswerKeyVersion({
    examSessionId,
    revisionReason,
    questions,
  });
};

const getOrCreateNormalizationVersion = async (
  examSessionId: string,
  reason: string,
  questions: AnswerKeyQuestionInput[]
) => {
  const sheets = await prisma.answerSheet.findMany({
    where: {
      examSessionId,
      uploadStatus: "UPLOADED",
      candidateId: { not: null },
      imageSha256: { not: null },
      objectKey: { not: null },
      uploadedAt: { not: null },
    },
    select: { answers: true },
  });
  const answers = sheets.flatMap((sheet) => sheet.answers === null ? [] : [sheet.answers]);
  const statistics = calculateCohortStatistics([{ examSessionId, questions, answers }]);
  const existing = await prisma.normalizationVersion.findFirst({
    where: { reason, shiftStatistics: { some: { examSessionId } } },
    include: { shiftStatistics: true },
    orderBy: { versionNumber: "desc" },
  });
  const shift = statistics.shiftStatistics[0];
  const storedShift = existing?.shiftStatistics[0];
  if (
    existing && storedShift && existing.shiftStatistics.length === 1 &&
    Number(existing.overallMean) === statistics.overallMean &&
    Number(existing.overallStandardDeviation) === statistics.overallStandardDeviation &&
    storedShift.examSessionId === examSessionId &&
    Number(storedShift.shiftMean) === shift.shiftMean &&
    Number(storedShift.shiftStandardDeviation) === shift.shiftStandardDeviation
  ) {
    return existing;
  }
  return createNormalizationVersion({ reason, ...statistics });
};

const candidateData = (index: number, namespace: string) => ({
  fullName: `Scenario 10 Demo Candidate ${index + 1}`,
  email: `${namespace}-${index + 1}@example.test`,
  mobile: `${namespace}-${index + 1}`,
  dateOfBirth: new Date("2000-01-01T00:00:00.000Z"),
});

const createDemoSheet = async (
  examSessionId: string,
  index: number,
  answers: Record<string, string>,
  namespace: string
): Promise<{ candidateToken: string }> => {
  const candidateAccess = createCandidateAccessToken();
  const identity = candidateData(index, namespace);
  const candidate = await prisma.candidate.upsert({
    where: { email: identity.email },
    create: {
      ...identity,
      admitCardAccessTokenHash: candidateAccess.tokenHash,
    },
    update: { admitCardAccessTokenHash: candidateAccess.tokenHash },
    select: { id: true },
  });
  const logicalSheetId = `${namespace}-${examSessionId}-${index + 1}`;
  const existingSheet = await prisma.answerSheet.findUnique({
    where: { logicalSheetId },
    select: {
      candidateId: true,
      examSessionId: true,
      answers: true,
      imageSha256: true,
      objectKey: true,
      uploadStatus: true,
    },
  });
  if (existingSheet) {
    if (
      existingSheet.candidateId !== candidate.id ||
      existingSheet.examSessionId !== examSessionId ||
      existingSheet.uploadStatus !== "UPLOADED" ||
      existingSheet.answers === null ||
      existingSheet.imageSha256 === null ||
      existingSheet.objectKey === null
    ) {
      throw new Error(
        `Existing Scenario 10 demo sheet ${logicalSheetId} does not match the seed`
      );
    }
    return { candidateToken: candidateAccess.token };
  }

  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lJ8AAAAASUVORK5CYII=",
    "base64"
  );
  const imageSha256 = createHash("sha256").update(image).digest("hex");
  const objectKey = `${namespace}/${examSessionId}/${logicalSheetId}.png`;
  const storage = getObjectStorageClient();
  const bucket = getAnswerSheetsBucket();
  await storage.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: objectKey,
      Body: image,
      ContentType: "image/png",
    })
  );

  await prisma.answerSheet.create({
    data: {
      logicalSheetId,
      examSessionId,
      candidateId: candidate.id,
      answers: answers as Prisma.InputJsonValue,
      uploadStatus: "UPLOADED",
      imageSha256,
      objectKey,
      contentType: "image/png",
      sizeBytes: image.byteLength,
      uploadedAt: new Date(),
    },
  });
  return { candidateToken: candidateAccess.token };
};

export const seedScenario10 = async (
  examSessionId: string,
  stage: "initial" | "revise",
  namespace = "scenario10-demo"
) => {
  const session = await prisma.examSession.findUnique({
    where: { id: examSessionId },
    select: { id: true },
  });
  if (!session) {
    throw new Error(`Exam session ${examSessionId} was not found`);
  }

  const storage = getObjectStorageClient();
  await ensureAnswerSheetsBucket(storage);

  const tokens: string[] = [];
  for (const [index, answers] of demoAnswers.entries()) {
    const created = await createDemoSheet(examSessionId, index, answers, namespace);
    tokens.push(created.candidateToken);
  }

  const keyV1 = await getOrCreateKeyVersion(examSessionId, KEY_V1_REASON, answerQuestions(false));
  const key = stage === "initial"
    ? keyV1
    : await getOrCreateKeyVersion(examSessionId, KEY_V2_REASON, answerQuestions(true));
  const questions = await prisma.answerKeyQuestion.findMany({
    where: { answerKeyVersionId: key.id },
  });
  const normalization = await getOrCreateNormalizationVersion(
    examSessionId,
    stage === "initial" ? NORMALIZATION_V1_REASON : NORMALIZATION_V2_REASON,
    questions
  );
  return { keyV1, key, normalization, tokens };
};

const main = async () => {
  const stage = process.env.SCENARIO10_DEMO_STAGE?.trim() || "initial";
  if (stage !== "initial" && stage !== "revise") {
    throw new Error("SCENARIO10_DEMO_STAGE must be initial or revise");
  }
  const examSessionId = process.env.SCENARIO10_EXAM_SESSION_ID?.trim();
  if (!examSessionId) {
    throw new Error("SCENARIO10_EXAM_SESSION_ID must identify an existing local exam session");
  }
  const { keyV1, key, normalization, tokens } = await seedScenario10(examSessionId, stage);
  console.log(`Scenario 10 demo ${stage} stage is ready.`);
  console.log(`SCENARIO10_EXAM_SESSION_ID=${examSessionId}`);
  console.log(`SCENARIO10_ANSWER_KEY_V1_ID=${keyV1.id}`);
  if (stage === "revise") {
    console.log(`SCENARIO10_ANSWER_KEY_V2_ID=${key.id}`);
  }
  console.log(`SCENARIO10_NORMALIZATION_${stage === "initial" ? "V1" : "V2"}_ID=${normalization.id}`);
  tokens.forEach((token, index) => {
    console.log(`SCENARIO10_CANDIDATE_${index + 1}_TOKEN=${token}`);
  });
  if (stage === "revise") {
    console.log(
      "The revised key changes questions 1, 2, and 3, and drops question 4."
    );
  }
};

if (require.main === module) {
  main()
    .catch((error: unknown) => {
      console.error("Could not seed Scenario 10 demo data.", error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
