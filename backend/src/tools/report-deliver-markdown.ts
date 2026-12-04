import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { artifactMetadata, uniqueSafeName } from '../artifacts/metadata.js';
import type { ArtifactStore } from '../artifacts/store.js';
import type { SynthesisScope } from '../subagent/synthesis.js';
import type { ToolMetadata } from './tool-metadata.js';

export const reportDeliverMarkdownMetadata = {
  name: 'report_deliver_markdown',
  label: '交付汇总 Markdown',
  description: '将本批子任务的汇总写成 Markdown 并作为文件交付给用户。相同文件名在本批次只交付一次。',
  parameters: Type.Object({
    fileName: Type.String({ minLength: 4, maxLength: 180, description: '带 .md 扩展名的文件名。' }),
    title: Type.Optional(Type.String({ maxLength: 200 })),
    summary: Type.Optional(Type.String({ maxLength: 1000 })),
    markdown: Type.String({ minLength: 1, maxLength: 262144 }),
  }, { additionalProperties: false }),
} satisfies ToolMetadata;

export function createReportDeliverMarkdownTool(store: ArtifactStore, conversationId: string,
  scope: () => SynthesisScope | undefined): ToolDefinition<typeof reportDeliverMarkdownMetadata.parameters> {
  return {
    ...reportDeliverMarkdownMetadata,
    defaultActive: false,
    executionMode: 'sequential',
    async execute(_id, { fileName, title, summary, markdown }, signal) {
      signal?.throwIfAborted();
      const report = scope();
      if (!report?.batchId || report.conversationId !== conversationId) throw new Error('此工具仅在自动汇报期间可用。');
      const name = fileName.normalize('NFC').trim();
      if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*\.md$/iu.test(name)) {
        throw new Error('请输入安全的 Markdown 文件名。');
      }
      const safeName = uniqueSafeName(name, new Set()).toLowerCase();
      const entry = await store.putStream({ sessionId: conversationId }, name, [Buffer.from(markdown)], {
        environment: 'host', report: { batchId: report.batchId, safeName },
      }, signal);
      const delivery = { kind: 'artifact_deliver', ...artifactMetadata(entry), title, summary };
      return { content: [{ type: 'text', text: `已向用户交付 ${entry.name}（${entry.artifactId}）。` }],
        details: { summary: delivery, delivery } };
    },
  };
}
