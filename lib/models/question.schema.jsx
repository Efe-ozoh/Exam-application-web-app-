import mongoose from "mongoose";

const QuestionSchema = new mongoose.Schema(
  {
    exam: {
      type: String, required: true, uppercase: true,
    },
    year: {
      type: Number, required: true, 
    },
    subject: {
      type: String, required: true, 
    },
   
    question: {  type: String, required: true, },

    // Shared reading-comprehension / context text that belongs with this
    // question. Optional: null for the overwhelming majority of questions.
    passage: { type: String, default: null },

    // Identifier of the passage this question belongs to (ALOC `category`,
    // e.g. "passage-a"). Questions sharing a passage share this value.
    passageGroup: { type: String, default: null },

    
    options: {
      A: { type: String, required: true },
      B: { type: String, required: true },
      C: { type: String, required: true },
      D: { type: String, required: true },
      // Optional fifth choice. Four-option questions simply have no E key,
      // so existing documents stay valid without a migration.
      E: { type: String },
    },

    answer: {
      type: String,
      enum: ["A", "B", "C", "D", "E"],
      required: true,
      // The stored answer must point at an option the question actually has,
      // so a five-option answer can never be saved on a four-option question.
      validate: {
        validator(value) {
          return Boolean(value && this.options && this.options[value]);
        },
        message: "The correct answer must match a filled option",
      },
    },

    explaination: { type: String, default: null },

    imgUrl: {
      type: String,
      default: null,
    },

    // Stable identifier for past questions imported by scripts/aloc.
    // Sparse + unique so the importer can upsert idempotently while every
    // existing question (and every manually created one) stays valid.
    alocQuestionId: {
      type: String,
      default: undefined,
      unique: true,
      sparse: true,
    },
  },
  { timestamps: true }
);

const Question = mongoose.models.Question || mongoose.model("Question", QuestionSchema);

export default Question;
