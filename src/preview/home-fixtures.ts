import { defaultPermissions } from '../features/enterprise/placeholder';
import { GENERAL_ASSISTANT_ID } from '../features/enterprise/general-assistant';
import type { SiliconEmployee, WorkItem } from '../features/enterprise/types';
import { createAvatar } from '@dicebear/core';
import * as toonHead from '@dicebear/toon-head';

export const homePreviewNow = new Date('2026-10-27T15:30:00+08:00').getTime();

const names = [
  ['爆品机会评估师', '爆品机会评估师', '机会评估'],
  ['抖音运营策略师', '抖音运营策略师', '抖音运营'],
  ['电商活动文案策划师', '电商活动文案策划师', '活动文案'],
  ['电商运营方案顾问', '电商运营方案顾问', '运营方案'],
  ['电商运营专家顾问', '电商运营专家顾问', '电商运营'],
  ['多平台电商协同经理', '多平台电商协同经理', '平台协同'],
  ['电商会员权益设计师', '电商会员权益设计师', '会员权益'],
  ['老餐馆介绍策划师', '老餐馆介绍策划师', '餐馆介绍'],
  ['电商社群运营师', '电商社群运营师', '社群运营'],
  ['复购增长顾问', '复购增长顾问', '复购增长'],
  ['优惠券策略师', '优惠券策略师', '优惠券策略'],
];

export const homePreviewEmployees: SiliconEmployee[] = names.map(([name, roleName, goodAt], index) => ({
  id: `preview-employee-${index + 1}`,
  name,
  avatar: createAvatar(toonHead, { seed: `home-preview-${index}` }).toDataUri(),
  avatarAsset: null,
  mark: name.slice(0, 1),
  roleName,
  department: '演示团队',
  availability: 'working',
  assignedToMe: true,
  intro: `${roleName}，用于首页视觉演示。`,
  goodAt: [goodAt],
  cannotDo: [],
  lastWorkedAt: index > 4 ? homePreviewNow - (index + 1) * 86400000 : null,
  allowedModels: ['preview-model'],
  skillIds: [],
  permissions: defaultPermissions(),
  templateVersion: 'preview',
}));

const workTitles = ['本月销售数据分析报告', '电商活动文案策划', 'RPA 自动化流程设计', '品牌图文素材生成', '短视频脚本生成'];
export const homePreviewWorks: WorkItem[] = workTitles.map((title, index) => ({
  id: `preview-work-${index + 1}`,
  title,
  goal: `${title}的演示任务`,
  kind: 'conversation',
  workType: { state: 'resolved', kind: 'conversation' },
  status: index === 0 ? 'running' : 'completed',
  isActive: index === 0,
  progress: index === 0 ? 62 : 100,
  currentEmployeeId: homePreviewEmployees[index].id,
  currentEmployeeName: homePreviewEmployees[index].name,
  steps: [],
  nextUserAction: null,
  createdAt: homePreviewNow - [2, 3, 5, 26, 27][index] * 3600000,
  startedAt: homePreviewNow - [2, 3, 5, 26, 27][index] * 3600000,
  completedAt: index === 0 ? null : homePreviewNow - [2, 3, 5, 26, 27][index] * 3600000,
  updatedAt: homePreviewNow - [2, 3, 5, 26, 27][index] * 3600000,
  participants: [homePreviewEmployees[index].id],
  deliverables: [],
  timeline: [],
  messages: [],
  activities: [],
  sharedContext: { goal: '', confirmedInputs: [], previousResults: [], userNotes: [] },
  stopReason: null,
  workDir: null,
} as WorkItem));

export const homePreviewStats = { total: 27, working: 0, idle: 10 };
export const homePreviewUnsubscribed = [
  { employeeId: 'market-research', name: '市场调研分析师', position: '市场调研', description: '收集行业与竞品信息，梳理市场机会，并产出供业务团队参考的调研简报。',
    capabilities: [{ id: 'competitor-research', name: '竞品分析', description: '对比目标竞品的定位、定价与渠道策略。' }] },
  { employeeId: 'brand-strategy', name: '品牌策略顾问', position: '品牌建设' },
  { employeeId: 'supply-chain', name: '供应链流程顾问', position: '供应链运营' },
  { employeeId: 'sales-data', name: '销售数据分析师', position: '销售分析',
    description: '汇总多个渠道的销售数据，核对订单、退款和实收金额，帮助运营人员定位异常并整理复盘材料。',
    capabilities: [
      { id: 'sales-reconciliation', name: '销售明细核对', description: '按订单编号关联销售、退款和结算明细，逐项核对商品、渠道归属与实收金额。遇到多次退款、重复入账或跨期结算时，将异常单独列出，保留原始记录和差异来源。\n\n输出可筛选的 Excel 差异明细与汇总表，方便财务和运营人员按渠道复核。' },
      { id: 'sales-reporting', name: '渠道表现复盘', description: '比较各渠道的销售额、订单量和退款率，标记明显波动并整理复盘要点。' },
    ] },
  { employeeId: 'customer-service', name: '客户服务质检员', position: '服务质检', description: '根据质检标准检查客服记录，归纳常见问题并给出改进建议。' },
  { employeeId: 'campaign-design', name: '活动创意策划师', position: '活动策划' },
].map((employee, index) => ({ ...employee, description: employee.description ?? '', capabilities: employee.capabilities ?? [],
  avatar: index === 5 ? null : createAvatar(toonHead, { seed: employee.employeeId }).toDataUri() }));
export const homePreviewEnterpriseEmployeeIds = new Set(['sales-data', 'customer-service']);
export const homePreviewUserName = '刘凌';
export const homePreviewGeneralAssistantId = GENERAL_ASSISTANT_ID;
