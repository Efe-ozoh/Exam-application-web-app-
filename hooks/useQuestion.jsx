"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { fetchQuestions, savePracticeResult } from "@/lib/serverRequests/index";
import { isFormalExamMode } from "@/lib/exam/constants";
import { createClient } from "@/lib/supabase/client";
import { calculateScore } from "@/utils/scoreCalculator";

const OPTION_LETTERS = ["A", "B", "C", "D", "E"];

/**
 * Copies whichever options the stored question has, in letter order. A-D are
 * always present; E is included only for five-option questions.
 */
const toCbtOptions = (options) => {
  const source = options && typeof options === "object" ? options : {};
  const result = {};

  for (const letter of OPTION_LETTERS) {
    const value = source[letter] ?? source[letter.toLowerCase()];

    if (typeof value === "string" && value.trim()) {
      result[letter] = value;
    }
  }

  return result;
};

const useQuestion = ({
  examMode = "",
  examSessionId = null,
  activeExamSession = null,
} = {}) => {
  const searchParams = useSearchParams();
  const hasSessionParams = Boolean(activeExamSession);

  // The active formal exam is authoritative. If a student opens a different
  // paper while one is in progress, the page resumes the stored session.
  const rawExamType = hasSessionParams
    ? typeof activeExamSession.examType === "string"
      ? activeExamSession.examType
      : ""
    : searchParams?.get("examType") ?? "";
  const examType = rawExamType.trim().toUpperCase();

  const sessionYear = activeExamSession?.year;
  const year = hasSessionParams
    ? sessionYear === null || sessionYear === undefined || sessionYear === ""
      ? ""
      : String(sessionYear)
    : searchParams?.get("year") ?? "";

  const subjectsParam = searchParams?.get("subjects") ?? "";

  // ExamOption sends the subjects as a JSON array. Older links used a
  // comma-separated list, so fall back to that for backwards compatibility.
  const subjects = (() => {
    if (hasSessionParams && Array.isArray(activeExamSession.subjects)) {
      return activeExamSession.subjects.filter(
        (subject) => typeof subject === "string",
      );
    }

    if (!subjectsParam) return [];

    try {
      const parsed = JSON.parse(subjectsParam);
      return Array.isArray(parsed)
        ? parsed.filter((subject) => typeof subject === "string")
        : [];
    } catch {
      return subjectsParam.split(",").filter(Boolean);
    }
  })();

  const subjectsKey = JSON.stringify(subjects);

  const [questions, setQuestions] = useState([]);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState({});
  const [submitted, setSubmitted] = useState(false);
  const [showScoreModal, setShowScoreModal] = useState(false);
  const [result, setResult] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const [isResultSaved, setIsResultSaved] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const savedResultRef = useRef(false);

  const isFormalExam = isFormalExamMode(examMode);
  const currentQuestion = questions[index] ?? null;

  useEffect(() => {
    let isActive = true;

    setIsLoading(true);
    setLoadError(null);

    const getQuestions = async () => {
      try {
        const response = await fetchQuestions(examType, year, subjects);
        if (!isActive) return;

        const examQuestions = response?.questions;

        if (!Array.isArray(examQuestions)) {
          throw new Error("Unexpected response from the questions API");
        }

        const formatted = examQuestions.map((q) => ({
          id: q._id ? String(q._id) : null,
          question: q.question,
          passage:
            typeof q.passage === "string" && q.passage.trim()
              ? q.passage
              : null,
          passageGroup:
            typeof q.passageGroup === "string" && q.passageGroup.trim()
              ? q.passageGroup
              : null,
          options: toCbtOptions(q.options),
          answer: q.answer?.toUpperCase() ?? null,
          subject: q.subject,
          exam: q.exam ?? "Unknown",
          year: q.year ?? "Unknown",
          imgUrl: q.imgUrl ?? null,
        }));

        setQuestions(formatted);
      } catch (error) {
        if (!isActive) return;

        console.error("Error fetching questions:", error);
        setQuestions([]);
        setLoadError(
          error?.message || "We couldn't load the questions for this selection.",
        );
      } finally {
        if (isActive) setIsLoading(false);
      }
    };

    getQuestions();

    return () => {
      isActive = false;
    };
  }, [examType, year, subjectsKey, reloadKey, examSessionId]);

  const reloadQuestions = () => setReloadKey((key) => key + 1);

  useEffect(() => {
    savedResultRef.current = false;
    setIndex(0);
    setAnswers({});
    setSubmitted(false);
    setShowScoreModal(false);
    setResult(null);
    setSaveError(null);
    setIsResultSaved(false);
  }, [examType, year, subjectsKey, examSessionId]);

  const handleSelect = (option) => {
    setAnswers((prev) => ({ ...prev, [index]: option }));
    console.log(currentQuestion)
  };

  const nextQuestion = () => index < questions.length - 1 && setIndex(index + 1);
  const prevQuestion = () => index > 0 && setIndex(index - 1);
  const questionNavigator = (i) => {
    setIndex(i);
    window.scrollTo({ top: 0, behavior: "smooth" });
    console.log(currentQuestion)
  };

  const submit = () => setSubmitted((prev) => !prev);

  const submitQuestions = () => {
    if (!questions.length) return null;

    const userAnswers = questions.map((_, i) => answers[i] ?? "");
    const nextResult = calculateScore(userAnswers, questions);

    setResult(nextResult);
    return nextResult;
  };

  const saveCompletedResult = async (nextResult) => {
    // The modal toggles open and closed, and the timer can also complete the
    // practice. Only store one result per completed practice.
    if (!nextResult || savedResultRef.current) return;

    savedResultRef.current = true;
    setIsResultSaved(false);
    setSaveError(null);

    try {
      // A practice can run longer than the access token's lifetime. Reading
      // the session here lets the browser client refresh the auth cookies
      // before the API request, so the server sees the current session.
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (!session) {
        savedResultRef.current = false;
        setSaveError(
          "Your session has expired. Please sign in again to save this result.",
        );
        return;
      }

      const saved = await savePracticeResult({
        examType: examType || "Practice",
        year: year ? Number(year) : null,
        subjects,
        examMode: examMode || undefined,
        ...(examSessionId ? { examSessionId } : {}),
        // Send the question IDs and the student's choices. The API uses the
        // IDs to fetch trusted question/answer data and recalculate the score.
        answers: questions.map((question, questionIndex) => ({
          questionId: question.id,
          answer:
            typeof answers[questionIndex] === "string"
              ? answers[questionIndex]
              : "",
        })),
      });

      // For a formal exam, the server confirms that the session was completed
      // and linked to the saved result. AI must stay locked until then.
      if (isFormalExam && saved?.examSessionCompleted !== true) {
        savedResultRef.current = false;
        setSaveError(
          "Your result was saved, but the examination session could not be closed. AI help will stay locked until the examination is submitted successfully.",
        );
        return;
      }

      setIsResultSaved(true);
    } catch (error) {
      // Let the dashboard retry if the save failed (offline, session expired).
      savedResultRef.current = false;
      setSaveError(
        error?.status === 401
          ? "Your session has expired. Please sign in again to save this result."
          : error?.message ||
              "We couldn't save your result. Please try again.",
      );
      console.error("Failed to save practice result:", error);
    }
  };

  const displayScoreModal = () => {
    if (!questions.length) return;

    if (!showScoreModal) {
      const nextResult = submitQuestions();
      void saveCompletedResult(nextResult);
    }

    setSubmitted(false);
    setShowScoreModal((prev) => !prev);
  };

  return {
    submitQuestions,
    displayScoreModal,
    handleSelect,
    nextQuestion,
    prevQuestion,
    reloadQuestions,
    currentQuestion,
    submit,
    questionNavigator,
    showScoreModal,
    questions,
    index,
    answers,
    submitted,
    result,
    isLoading,
    loadError,
    saveError,
    isFormalExam,
    isResultSaved,
  };
};

export default useQuestion;
