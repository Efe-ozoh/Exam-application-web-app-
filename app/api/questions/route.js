import { NextResponse } from "next/server";
import connectDB from "@/lib/mongoose";
import Question from "@/lib/models/question.schema.jsx";
import {
  ADMIN_COOKIE_NAME,
  isValidAdminSessionToken,
} from "@/lib/auth/admin-session";
import {
  isJambExamType,
  normalizeExamSubjects,
} from "@/lib/practice/constants";
import {
  getQuestionQuota,
  selectQuotaQuestions,
} from "@/lib/practice/question-quota.mjs";

const REQUIRED_OPTION_LETTERS = ["A", "B", "C", "D"];
const ALLOWED_ANSWERS = ["A", "B", "C", "D", "E"];

/**
 * Loads a fixed-size paper: each subject contributes exactly its quota
 * (English 60, every other subject 40). Extra questions for the chosen year
 * are trimmed, and a shortfall is completed from the same subject's other
 * years.
 */
async function fetchFixedCountQuestions({ examType, year, subjects }) {
  const paper = [];

  for (const subject of subjects) {
    const sameYear = await Question.find({ exam: examType, year, subject });

    let otherYears = [];

    if (sameYear.length < getQuestionQuota(subject)) {
      otherYears = await Question.find({
        exam: examType,
        subject,
        year: { $ne: year },
      });
    }

    paper.push(...selectQuotaQuestions({ subject, year, sameYear, otherYears }));
  }

  return paper;
}

export async function POST(req) {
  try {
    const cookie = req.cookies.get(ADMIN_COOKIE_NAME);

    if (!isValidAdminSessionToken(cookie?.value)) {
      return NextResponse.json(
        { success: false, message: "Unauthorized" },
        { status: 401 }
      );
    }

    await connectDB();

    const body = await req.json().catch(() => null);

    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { success: false, message: "Request body is required" },
        { status: 400 }
      );
    }

    const { exam, year, subject, question, options, answer, imgUrl } = body;
    const normalizedOptions = options && typeof options === "object" ? options : {};
    const normalizedYear = year === "" || year === null || year === undefined ? null : Number(year);
    const readOption = (letter) => {
      const value =
        normalizedOptions[letter] ?? normalizedOptions[letter.toLowerCase()];

      return value === undefined || value === null ? "" : String(value).trim();
    };

    if (!exam || !subject || !question) {
      return NextResponse.json(
        { success: false, message: "Missing required fields" },
        { status: 400 }
      );
    }

    // A-D stay mandatory so every existing four-option question keeps
    // validating exactly as before; E is only stored when it is provided.
    if (!REQUIRED_OPTION_LETTERS.every((letter) => readOption(letter))) {
      return NextResponse.json(
        { success: false, message: "All four options are required" },
        { status: 400 }
      );
    }

    const normalizedAnswer =
      typeof answer === "string" ? answer.trim().toUpperCase() : "";

    if (!ALLOWED_ANSWERS.includes(normalizedAnswer)) {
      return NextResponse.json(
        {
          success: false,
          message: "Correct answer must be one of A, B, C, D, or E",
        },
        { status: 400 }
      );
    }

    const storedOptions = {
      A: readOption("A"),
      B: readOption("B"),
      C: readOption("C"),
      D: readOption("D"),
    };
    const optionE = readOption("E");

    if (optionE) storedOptions.E = optionE;

    if (!storedOptions[normalizedAnswer]) {
      return NextResponse.json(
        {
          success: false,
          message: "Correct answer must match a filled option",
        },
        { status: 400 }
      );
    }

    const newQuestion = await Question.create({
      exam: String(exam).trim(),
      subject: String(subject).trim(),
      year: normalizedYear,
      question: String(question).trim(),
      options: storedOptions,
      answer: normalizedAnswer,
      imgUrl: imgUrl || null,
    });

    return NextResponse.json(
      { success: true, question: newQuestion },
      { status: 201 }
    );
  } catch (error) {
    console.error(error);

    return NextResponse.json(
      { success: false, message: error.message || "Something went wrong" },
      { status: 500 }
    );
  }
}

export async function GET(req) {
  try {
    await connectDB();

    const { searchParams } = new URL(req.url);
    const examType = searchParams.get("examType");
    const yearParam = searchParams.get("year");
    const subjectsParam = searchParams.get("subjects");

    let subjects = [];

    if (subjectsParam) {
      try {
        const parsed = JSON.parse(subjectsParam);
        subjects = Array.isArray(parsed) ? parsed : [];
      } catch {
        subjects = [];
      }
    }

    // Keep the JAMB combination authoritative on the server. Three old
    // non-English subjects are normalized with English; any other invalid
    // combination is rejected with a clear message.
    if (isJambExamType(examType)) {
      const normalized = normalizeExamSubjects(subjects, examType);

      if (!normalized.ok) {
        return NextResponse.json(
          { success: false, message: normalized.message },
          { status: 400 }
        );
      }

      subjects = normalized.subjects;
    }

    const query = {};

    if (examType) query.exam = examType;
    if (yearParam) query.year = Number(yearParam);
    if (subjects.length > 0) query.subject = { $in: subjects };

    // A practice/mock paper must always contain the fixed number of questions
    // per subject. Only apply the quota to a fully specified paper so older
    // callers that list questions without a year keep their previous results.
    const questions =
      examType && yearParam && subjects.length > 0
        ? await fetchFixedCountQuestions({
            examType,
            year: Number(yearParam),
            subjects,
          })
        : await Question.find(query);

    return NextResponse.json({ success: true, questions });
  } catch (error) {
    console.error(error);
    return NextResponse.json(
      { success: false, error: error.message || "Something went wrong" },
      { status: 500 }
    );
  }
}

  