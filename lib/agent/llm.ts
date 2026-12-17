import { ChatGroq } from "@langchain/groq";
import { ChatOpenAI } from "@langchain/openai";
import { getGeminiApiKey, getGroqApiKey } from "../app-state";
import { GEMINI_BASE_URL, GEMINI_MODEL } from "../claude";

/** Chat model for agent nodes: Groq if a Groq key is set, else Gemini. */
export async function getChatModel(opts: {
  temperature: number;
  maxTokens: number;
}) {
  const groqKey = await getGroqApiKey();
  if (groqKey) {
    return new ChatGroq({
      ...opts,
      apiKey: groqKey,
      model: "llama-3.3-70b-versatile",
      maxRetries: 0,
    });
  }

  const geminiKey = await getGeminiApiKey();
  if (!geminiKey) {
    throw new Error(
      "No AI key configured. Set GROQ_API_KEY or GEMINI_API_KEY, or add a key in Settings.",
    );
  }
  return new ChatOpenAI({
    ...opts,
    apiKey: geminiKey,
    model: GEMINI_MODEL,
    // Gemini returns transient 503 "high demand" often; SDK retries with backoff.
    maxRetries: 3,
    configuration: { baseURL: GEMINI_BASE_URL },
    // thinking would consume maxTokens and return empty text
    modelKwargs: { reasoning_effort: "low" },
  });
}
