/** latest/evidence 仅标识历史诊断数据，不再选择运行时行为。 */
export type ContextStrategy = 'unified' | 'latest' | 'evidence';
export interface ContextPolicy { strategy: ContextStrategy }
