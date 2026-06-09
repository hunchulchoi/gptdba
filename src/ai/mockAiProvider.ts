import { CompletionRequest, CompletionResult } from "../domain/types";
import { AiProvider } from "./aiProvider";

export class MockAiProvider implements AiProvider {
  readonly id = "mock";

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => [text.length, countVowels(text), text.split(/\s+/).filter(Boolean).length]);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    return {
      text: [
        "select",
        "  c.id as customer_id,",
        "  sum(o.total_amount) as total_amount",
        "from customers c",
        "join orders o on o.customer_id = c.id",
        "group by c.id;",
        "",
        "-- Context used:",
        request.prompt.slice(0, 200),
      ].join("\n"),
    };
  }
}

function countVowels(text: string): number {
  return (text.match(/[aeiou]/gi) ?? []).length;
}
