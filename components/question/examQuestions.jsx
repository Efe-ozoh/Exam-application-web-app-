"use client";

import { MathJax } from "better-react-mathjax";
import QuestionOptions from "./questionOptions";

const ExamQuestion = ({
  currentQuestion,
  index,
  total,
  selectedAnswer,
  handleSelect,
}) => {
  return (
    <div>
      <div className="flex justify-between mb-4 text-gray-700">
        <span className="text-lg font-semibold">
          Question {index + 1} of {total}
        </span>
      </div>

      <div className="text-lg mb-6">
        {currentQuestion?.passage ? (
          <section
            aria-label="Reading passage"
            className="mb-5 rounded-lg border border-slate-200 bg-slate-50 p-4"
          >
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
              Passage
            </p>
            <div className="whitespace-pre-line text-base leading-relaxed text-slate-800">
              {currentQuestion.passage}
            </div>
          </section>
        ) : null}

        <MathJax dynamic>
          {currentQuestion?.question}
        </MathJax>

        {currentQuestion?.imgUrl && (
          <div className="w-full sm:w-2/3 md:w-1/2 lg:w-1/3 m-auto">
            <img
              src={currentQuestion.imgUrl}
              alt="Exam illustration"
              className="w-full h-auto rounded-md shadow"
              loading="lazy"
            />
          </div>
        )}

      </div>

      <QuestionOptions
        options={currentQuestion.options}
        selected={selectedAnswer}
        onSelect={handleSelect}
      />
    </div>
  );
};

export default ExamQuestion;