export interface AnswerKeyQuestion {
  questionNumber: number;
  acceptedAnswers: string[];
  isDropped: boolean;
}

export type CandidateAnswers = Record<string, string | null | undefined>;

export interface RawMarkResult {
  rawMarks: number;
  wrongAnswerCount: number;
  blankAnswerCount: number;
}

export const calculateRawMarks = (
  answers: CandidateAnswers,
  questions: AnswerKeyQuestion[]
): RawMarkResult => {
  let quarterMarks = 0;
  let wrongAnswerCount = 0;
  let blankAnswerCount = 0;
  const seenQuestions = new Set<number>();

  for (const question of questions) {
    if (
      !Number.isInteger(question.questionNumber) ||
      question.questionNumber < 1 ||
      question.questionNumber > 150 ||
      seenQuestions.has(question.questionNumber)
    ) {
      throw new Error("Answer key contains an invalid or duplicate question number");
    }
    seenQuestions.add(question.questionNumber);

    if (question.isDropped) {
      if (question.acceptedAnswers.length !== 0) {
        throw new Error("Dropped questions cannot have accepted answers");
      }
      quarterMarks += 4;
      continue;
    }
    if (question.acceptedAnswers.length === 0) {
      throw new Error("Non-dropped questions require an accepted answer");
    }

    const selected = answers[String(question.questionNumber)];
    if (
      selected !== undefined &&
      selected !== null &&
      typeof selected !== "string"
    ) {
      throw new Error("Candidate answers must be strings or blank");
    }
    if (selected === undefined || selected === null || selected.trim() === "") {
      blankAnswerCount += 1;
      continue;
    }

    const normalized = selected.trim().toUpperCase();
    const accepted = question.acceptedAnswers.some(
      (answer) => answer.trim().toUpperCase() === normalized
    );
    if (accepted) {
      quarterMarks += 4;
    } else {
      quarterMarks -= 1;
      wrongAnswerCount += 1;
    }
  }

  return {
    rawMarks: quarterMarks / 4,
    wrongAnswerCount,
    blankAnswerCount,
  };
};

export const normalizeMarks = (
  rawMarks: number,
  shiftMean: number,
  shiftStandardDeviation: number,
  overallMean: number,
  overallStandardDeviation: number
): number => {
  if (
    ![rawMarks, shiftMean, shiftStandardDeviation, overallMean, overallStandardDeviation].every(
      Number.isFinite
    ) ||
    shiftStandardDeviation <= 0 ||
    overallStandardDeviation <= 0
  ) {
    throw new Error("Normalization statistics must be finite with positive deviations");
  }

  const normalized =
    ((rawMarks - shiftMean) / shiftStandardDeviation) *
      overallStandardDeviation +
    overallMean;
  return Math.round((normalized + Number.EPSILON) * 100) / 100;
};
