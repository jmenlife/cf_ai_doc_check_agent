import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { checkDocuments, readDocuments } from "./read-docs";
import type { ChatAgent } from "./server";

export type { ReadDoc } from "./read-docs";

// Quick check: the files attached in one chat message are one shipment.
export class DocCheckWorkflow extends AgentWorkflow<ChatAgent, { checkId: string; fileCount: number }> {
  async run(event: AgentWorkflowEvent<{ checkId: string; fileCount: number }>, step: AgentWorkflowStep) {
    const { checkId } = event.payload;

    // Steps 1 and 2: read each file and check every value against its text.
    const docs = await readDocuments(step, this.agent, this.env.AI, checkId);

    // Step 3: plain code runs the rules on the verified values.
    const result = await step.do("run-rules", async () => checkDocuments(docs, await this.agent.getSettings()));

    // Step 4: save the check to memory.
    await step.do("save-check", async () => {
      await this.agent.finishCheck(checkId, docs, result);
    });

    await step.reportComplete({ checkId });
  }
}

// Batch: files dropped on the board can belong to many shipments.
// Each one is read, matched to a shipment on the pickup list, and the
// affected shipments are checked again with everything they now have.
export class BatchWorkflow extends AgentWorkflow<ChatAgent, { batchId: string }> {
  async run(event: AgentWorkflowEvent<{ batchId: string }>, step: AgentWorkflowStep) {
    const { batchId } = event.payload;
    const docs = await readDocuments(step, this.agent, this.env.AI, batchId);
    await step.do("file-and-recheck", async () => {
      await this.agent.fileBatch(batchId, docs);
    });
    await step.reportComplete({ batchId });
  }
}
