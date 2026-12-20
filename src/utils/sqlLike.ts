/**
 * ILIKE 模式转义（叶子模块）。
 *
 * 文本里的 % 和 _ 在 ilike 里是通配符，不转义会匹配到别的句子。
 * 独立成文件的原因：cloudAudioPaths 已依赖 supabaseService，supabaseService 反过来
 * 再从 cloudAudioPaths 引入会成环；两边都从这里取就没有环。
 */
export const escapeLikePattern = (text: string): string => {
  return text.replace(/[%_]/g, '\\$&');
};
