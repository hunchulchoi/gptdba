import { AiProvider } from "../ai/aiProvider";
import { SqlDraft } from "../domain/types";
import { SearchService } from "./searchService";

export class TextToSqlService {
  constructor(
    private readonly searchService: SearchService,
    private readonly aiProvider: AiProvider,
  ) {}

  async generateDraft(question: string): Promise<SqlDraft> {
    const context = await this.searchService.search(question, 8);
    const prompt = [
      "You are drafting SQL from database metadata.",
      "Return a read-only SQL draft. Do not claim it was executed.",
      `Question: ${question}`,
      "Retrieved context:",
      ...context.map((result) => `- ${result.entityType} ${result.label}: ${result.reason}`),
    ].join("\n");
    const completion = await this.aiProvider.complete({ prompt });

    return {
      sql: completion.text,
      explanation: "Draft generated from retrieved metadata context. Review before running.",
      context,
    };
  }
}
