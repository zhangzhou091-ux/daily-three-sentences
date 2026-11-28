/**
 * TTS 语音守卫文案（单一出处）
 *
 * 播放链路上的两个服务（elevenLabsService / minimaxTtsService）和调度层（geminiService）
 * 都需要返回同一组文案，页面层再按常量精确识别。放在独立模块，避免服务层与调度层互相引用。
 *
 * 统一不变量：正向确认云端存在 ⇒ 计费引擎不生成。
 * - CLOUD_AUDIO_BLOCKED_ERROR      ：云端确认存在，但当前网络取不回
 * - CLOUD_AUDIO_PLAY_FAILED_ERROR ：云端音频已取回（存在性已被正向证明），但本次无法播放
 */

/** HEAD-blocked：云端已有、信号差取不回。speak 返回的 error，页面层按此常量精确识别 */
export const CLOUD_AUDIO_BLOCKED_ERROR = '云端已有语音，当前信号差无法取回，请稍后重试';

/** 已取回但播放失败：下载成功即存在性证明，不再调合成接口 */
export const CLOUD_AUDIO_PLAY_FAILED_ERROR = '云端已有语音，本次无法播放，请稍后重试';

/**
 * 登记查不到、按路径也没找到：无法区分「从没生成过」和「有旧录音但这次没查到」。
 * 计费引擎不生成（与管理页弱网下的拦截同一口径），网络恢复后自动恢复
 */
export const CLOUD_AUDIO_UNCONFIRMED_ERROR = '网络不佳，无法确认云端是否已有语音，请稍后重试';
