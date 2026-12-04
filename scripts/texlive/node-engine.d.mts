export interface NodeEngine {
  call(msg: Record<string, unknown>): Promise<any>;
  /** TeX-tree URLs the engine requested, in order. */
  requests: string[];
  close(): void;
}
export function startNodeEngine(opts: { treeDir: string; engineJs?: string }): Promise<NodeEngine>;
