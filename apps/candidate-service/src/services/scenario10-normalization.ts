import {
  calculateRawMarks,
  type AnswerKeyQuestion,
} from "../../../../workers/scoring-worker/src/marking";

interface ShiftCohort {
  examSessionId: string;
  questions: AnswerKeyQuestion[];
  answers: unknown[];
}

const populationStatistics = (marks: number[]) => {
  if (marks.length === 0) {
    throw new Error("Cannot normalize an empty scoring cohort");
  }
  const mean = marks.reduce((sum, mark) => sum + mark, 0) / marks.length;
  const variance = marks.reduce((sum, mark) => sum + (mark - mean) ** 2, 0) / marks.length;
  const deviation = Number(Math.sqrt(variance).toFixed(4));
  return { mean: Number(mean.toFixed(4)), deviation: deviation || 1 };
};

export const calculateCohortStatistics = (cohorts: ShiftCohort[]) => {
  const shifts = cohorts.map(({ examSessionId, questions, answers }) => {
    const marks = answers.map((response) => {
      if (typeof response !== "object" || response === null || Array.isArray(response)) {
        throw new Error("Cohort responses must be answer objects");
      }
      return calculateRawMarks(response as Record<string, string | null>, questions).rawMarks;
    });
    return { examSessionId, marks, ...populationStatistics(marks) };
  });
  const overall = populationStatistics(shifts.flatMap(({ marks }) => marks));
  return {
    overallMean: overall.mean,
    overallStandardDeviation: overall.deviation,
    shiftStatistics: shifts.map(({ examSessionId, mean, deviation }) => ({
      examSessionId,
      shiftMean: mean,
      shiftStandardDeviation: deviation,
    })),
  };
};
