// The output of memroot.search: memroot's answer with each memory of its pack printed once, in five
// fields, and the reminder of when to search again.

export const REMINDER = "Search again after a command or test fails, when the work moves to another part of the code, and before an action that cannot be undone. Rate the memories you used with memroot.feedback.";

const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value);
const texts = values => values.filter(value => typeof value === "string" && value.trim());

/** `values` without repeats, compared without surrounding white space. */
function distinct(values, seen = new Set()) {
  return values.filter(value => {
    const key = value.trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * One memory of memroot's pack as { memory_id, kind, title, lesson, why }: `lesson` is the summary,
 * then each assertion statement that differs from it; `why` is the distinct evidence summaries.
 * A text that appears in `lesson` is not repeated in `why`.
 */
export function compactMemory(memory) {
  if (!isObject(memory)) return memory;
  const assertions = Array.isArray(memory.assertions) ? memory.assertions.filter(isObject) : [];
  const seen = new Set();
  const lesson = distinct(texts([memory.summary, ...assertions.map(assertion => assertion.statement)]), seen);
  const evidence = assertions.flatMap(assertion => (Array.isArray(assertion.evidence) ? assertion.evidence : []));
  const why = distinct(texts(evidence.map(item => item?.summary)), seen);
  return { memory_id: memory.memory_id ?? null, kind: memory.kind ?? null, title: memory.title ?? null, lesson: lesson.join("\n"), why: why.join("\n") };
}

/** What memroot.search prints for memroot's `answer`; an answer without a pack keeps its fields. */
export function searchOutput(answer) {
  const output = isObject(answer) ? { ...answer } : { result: answer };
  if (Array.isArray(output.pack)) output.pack = output.pack.map(compactMemory);
  return { ...output, reminder: REMINDER };
}
