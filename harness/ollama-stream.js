// Strands' OpenAI chat adapter opens a content block for every streamed tool call but closes them
// all only when the message finishes. Ollama sends each parallel tool call as its own chunk, so the
// blocks overlap and only the last call survives: a planner that writes seven step files and then
// calls check_plan in one turn ends up only calling check_plan. This closes the open block before
// the next one starts, and drops the matching extra stops at the end.
import { OpenAIModel } from '@strands-agents/sdk/models/openai';

export async function* closeBlocksInOrder(events) {
  let open = false;
  for await (const event of events) {
    if (event.type === 'modelContentBlockStartEvent') {
      if (open) yield { type: 'modelContentBlockStopEvent' };
      open = true;
    } else if (event.type === 'modelContentBlockStopEvent') {
      if (!open) continue;
      open = false;
    }
    yield event;
  }
}

export class SequentialToolCallsModel extends OpenAIModel {
  stream(messages, options) {
    return closeBlocksInOrder(super.stream(messages, options));
  }
}
