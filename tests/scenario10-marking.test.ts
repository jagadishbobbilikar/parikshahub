import {
  calculateRawMarks,
  normalizeMarks,
} from "../workers/scoring-worker/src/marking";
import { calculateCohortStatistics } from "../apps/candidate-service/src/services/scenario10-normalization";

describe("Scenario 10 marking and normalization", () => {
  it("applies multiple accepted answers, wrong, blank, and dropped-question marks", () => {
    const result = calculateRawMarks(
      { "1": " c ", "2": "A" },
      [
        {
          questionNumber: 1,
          acceptedAnswers: ["A", "C"],
          isDropped: false,
        },
        {
          questionNumber: 2,
          acceptedAnswers: ["B"],
          isDropped: false,
        },
        {
          questionNumber: 3,
          acceptedAnswers: [],
          isDropped: true,
        },
        {
          questionNumber: 4,
          acceptedAnswers: ["A"],
          isDropped: false,
        },
      ]
    );

    expect(result).toEqual({
      rawMarks: 1.75,
      wrongAnswerCount: 1,
      blankAnswerCount: 1,
    });
  });

  it("uses separate shift and overall statistics and rounds to two decimals", () => {
    expect(normalizeMarks(10, 8, 3, 55, 4)).toBe(57.67);
  });

  it("pools individual marks across shifts and uses a unit deviation for a constant cohort", () => {
    const questions = [{ questionNumber: 1, acceptedAnswers: ["A"], isDropped: false }];
    const stats = calculateCohortStatistics([
      { examSessionId: "shift-1", questions, answers: [{ "1": "A" }] },
      { examSessionId: "shift-2", questions, answers: [{}, {}, {}] },
    ]);
    expect(stats).toEqual({
      overallMean: 0.25,
      overallStandardDeviation: 0.433,
      shiftStatistics: [
        { examSessionId: "shift-1", shiftMean: 1, shiftStandardDeviation: 1 },
        { examSessionId: "shift-2", shiftMean: 0, shiftStandardDeviation: 1 },
      ],
    });
    expect(normalizeMarks(1, 1, 1, stats.overallMean, stats.overallStandardDeviation)).toBe(0.25);
    expect(calculateCohortStatistics([
      { examSessionId: "shift-1", questions, answers: [{}, {}] },
    ]).overallStandardDeviation).toBe(1);
  });

  it("rejects invalid deviations and malformed dropped questions", () => {
    expect(() => normalizeMarks(10, 8, 0, 55, 4)).toThrow(
      "positive deviations"
    );
    expect(() =>
      calculateRawMarks(
        {},
        [{ questionNumber: 1, acceptedAnswers: ["A"], isDropped: true }]
      )
    ).toThrow("Dropped questions cannot have accepted answers");
  });
});
