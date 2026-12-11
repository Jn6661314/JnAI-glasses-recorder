/* ============ 静态数据 ============ */
/* 注意：引导页数据 ONBOARD 定义在 app.js（含最新的“本地转写”文案），此处不要再重复声明，
   否则 app.js 会因顶层 const 重复而整个脚本语法报错，导致启动白屏。 */

const TILES = [
  { cls:'t1', img:'images/onboard/cycling.webp', cap:'骑行导航' },
  { cls:'t2', img:'images/onboard/intercom.webp', cap:'组队定位与对讲' },
  { cls:'t3', img:'images/onboard/analysis.webp', cap:'动作复盘' },
  { cls:'t4', img:'images/onboard/capture_sunset.png', cap:'第一视角拍摄' },
  { cls:'t5', img:'images/onboard/face_translation.webp', cap:'面对面\n翻译' },
  { cls:'t6', img:'images/onboard/remote_translation.webp', cap:'远程语音翻译' },
  { cls:'t7', img:'images/onboard/meeting_notes.webp', cap:'录音手记' },
];

const SCENES = [
  { title:'商务会议', desc:'理清讨论与待办', img:'images/scene/scene_business_meeting_cover.webp', icon:'images/icons_dark/huiyi.png' },
  { title:'头脑风暴沟通', desc:'记下决定和分工', img:'images/scene/scene_idea_cover.webp', icon:'images/icons_dark/biaoqing.png' },
  { title:'留下一条灵感', desc:'留住此刻的想法，随时回听', img:'images/scene/scene_work_idea_cover.webp', icon:'images/icons_dark/luyin.png' },
  { title:'课堂笔记', desc:'留下讲解和例子，课后随时回看', img:'images/scene/scene_class_cover.webp', icon:'images/icons_dark/wendang.png' },
];
