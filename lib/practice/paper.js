import Question from "@/lib/models/question.schema.jsx";
import {
  getQuestionQuota,
  selectQuotaQuestions,
} from "@/lib/practice/question-quota.mjs";

/**
 * Loads a fixed-size paper: each subject contributes exactly its quota
 * (English 60, every other subject 40). Extra questions for the chosen year
 * are trimmed, and a shortfall is completed from the same subject's other
 * years.
 *
 * Both the page that serves the paper and the endpoint that scores it use this
 * loader, and questions are ordered by id, so a submission is always checked
 * against exactly the paper the student was shown.
 */
export async function fetchFixedCountQuestions({
  examType,
  year,
  subjects,
  projection = null,
}) {
  const paper = [];

  for (const subject of subjects) {
    let sameYearQuery = Question.find({ exam: examType, year, subject }).sort({
      _id: 1,
    });

    if (projection) sameYearQuery = sameYearQuery.select(projection);

    const sameYear = await sameYearQuery;

    let otherYears = [];

    if (sameYear.length < getQuestionQuota(subject)) {
      let otherYearsQuery = Question.find({
        exam: examType,
        subject,
        year: { $ne: year },
      }).sort({ _id: 1 });

      if (projection) otherYearsQuery = otherYearsQuery.select(projection);

      otherYears = await otherYearsQuery;
    }

    paper.push(...selectQuotaQuestions({ subject, year, sameYear, otherYears }));
  }

  return paper;
}

/**
 * The set of question ids in a served paper, normalized for comparison with
 * submitted ids.
 */
export function getPaperQuestionIds(paper) {
  return new Set(
    (Array.isArray(paper) ? paper : [])
      .map((question) => {
        const id = question?._id ?? question?.id;
        return id === undefined || id === null ? "" : String(id).toLowerCase();
      })
      .filter(Boolean)
  );
}
