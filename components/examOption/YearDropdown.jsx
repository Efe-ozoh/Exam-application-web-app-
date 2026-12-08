import React, { useMemo } from "react";

// UTME years students can practise: 2019 through the most recent exam.
const EXAM_YEARS = Array.from(
  { length: 2025 - 2019 + 1 },
  (_, index) => 2025 - index,
);

export default function YearDropdown({ value, onChange}) {

  const years = EXAM_YEARS;

  return (
    <div>
      <label className="block text-sm font-medium text-gray-700">Year</label>
      <select
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="mt-2 w-full rounded-lg border px-3 py-2"
      >
        {years.map((y) => (
          <option key={y} value={y}>
            {y}
          </option>
        ))}
      </select>
    </div>
  );
}