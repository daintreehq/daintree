import { afterEach, describe, expect, it, vi } from "vitest";
import { noteQuestionAsked, onQuestionAsked, type QuestionAsked } from "../questionAsked.js";

const asked = (questionId: string): QuestionAsked => ({
  questionId,
  terminalId: "w1",
  projectId: "proj-1",
  launchGeneration: 3,
  agentIncarnation: "1",
  askedAt: 1_000,
});

describe("questionAsked (#18343)", () => {
  const offs: Array<() => void> = [];
  afterEach(() => {
    for (const off of offs.splice(0)) off();
    vi.restoreAllMocks();
  });

  it("tells every listener of each question, and none once it has gone", () => {
    const first: string[] = [];
    const second: string[] = [];
    offs.push(onQuestionAsked((question) => first.push(question.questionId)));
    const offSecond = onQuestionAsked((question) => second.push(question.questionId));
    noteQuestionAsked(asked("q-1"));
    offSecond();
    noteQuestionAsked(asked("q-2"));
    expect(first).toEqual(["q-1", "q-2"]);
    expect(second).toEqual(["q-1"]);
  });

  it("keeps telling the others when one listener throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const heard: string[] = [];
    offs.push(
      onQuestionAsked(() => {
        throw new Error("boom");
      })
    );
    offs.push(onQuestionAsked((question) => heard.push(question.questionId)));
    expect(() => noteQuestionAsked(asked("q-1"))).not.toThrow();
    expect(heard).toEqual(["q-1"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
