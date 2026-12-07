import { douyinVideoUrl } from '../../shared/douyin-links'

export const douyinPrompts = {
  works: '查询我最近发布的抖音作品（最多 10 条）。列出可用的标题、作品 ID 和原页链接，并总结适合延展的原创选题。',
  favorites: '读取我最近收藏的抖音作品（最多 10 条）。按主题归类，保留来源链接，提出适合我自己的原创选题。',
  package: '以我的近期抖音作品为参考，制作下一条原创短视频的发布素材。输出选题、标题、口播脚本、分镜、字幕文案和发布检查清单；将发布包保存为可下载的工作结果。参考与原创内容分列，缺失的数据不要编造，不要替我发布。',
}

export function douyinResearchPrompt(id: string): string {
  return `研究这条抖音作品：${douyinVideoUrl(id)}（作品 ID：${id}）。仅查询平台可返回的文本，注明来源，区分作品事实和推断。分析开场、叙事结构与可借鉴方法，建议三个原创选题；没有可用文本就明确说明。`
}
