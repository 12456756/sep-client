import { z } from 'zod'

const resourceId = z.string().min(1).max(128)
const nullableText = z.string().nullable()
const count = z.number().int().nonnegative()
const skillContent = z.string().refine(value => value.trim().length > 0, 'Skill content cannot be blank')

export const platformEmployeeCapabilitySchema = z.object({
  id: resourceId, name: z.string(), description: z.string(), type: z.string().optional(),
}).passthrough()

export const avatarAssetSchema = z.object({
  id: z.string().min(1),
  version: z.string().nullable(),
  portraitUrl: z.string().min(1),
  faceUrl: z.string().min(1),
}).passthrough()

export const enterpriseOverviewSchema = z.object({
  enterprise: z.object({ id: z.string(), name: z.string(), logo: nullableText }).passthrough(),
  permissions: z.object({
    grantVisibility: z.enum(['ENTERPRISE', 'SELF']),
    departmentGrantInheritance: z.literal('DIRECT_DEPARTMENT_ONLY'),
    personalReportingSupported: z.literal(false),
  }).passthrough(),
  statistics: z.object({
    employeeCount: count, subscriptionCount: count,
    activeEmployeeCount: count, currentUserAvailableEmployeeCount: count,
  }).passthrough(),
  employees: z.array(z.object({
    employeeId: z.string(), subscriptionId: z.string(), name: z.string(),
    avatar: nullableText, avatarAsset: avatarAssetSchema.nullable().optional(), position: z.string(), description: z.string(),
    status: z.enum(['ACTIVE', 'PAUSED', 'EXPIRED', 'TERMINATED']),
    employeeStatus: z.string(), endDate: nullableText,
    active: z.boolean(), currentUserCanUse: z.boolean(),
    capabilities: z.array(platformEmployeeCapabilitySchema).optional(),
  }).passthrough()),
}).passthrough()

export const platformEmployeeSchema = z.object({
  employeeId: resourceId, name: z.string(), position: z.string(), description: z.string(),
  avatar: nullableText.optional(), avatarAsset: avatarAssetSchema.nullable().optional(),
  functionalCategory: z.string().nullable().optional(), employeeStatus: z.string(),
  availability: z.string(), canApply: z.boolean(), capabilities: z.array(platformEmployeeCapabilitySchema),
  updatedAt: z.string(),
}).passthrough()

export const platformEmployeePageSchema = z.object({
  items: z.array(platformEmployeeSchema), page: z.number().int().min(1),
  pageSize: z.number().int().positive(), total: count, hasNextPage: z.boolean(),
}).passthrough()

export const employeeAccessRequestSchema = z.object({
  requestId: resourceId, status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']),
  targetType: z.enum(['ENTERPRISE_SUBSCRIPTION', 'PLATFORM_EMPLOYEE']),
  employee: z.object({ employeeId: resourceId, subscriptionId: resourceId.nullable(), name: z.string() }).passthrough(),
  requestedCapabilities: z.array(resourceId), createdAt: z.string(), updatedAt: z.string(), message: z.string().optional(),
}).passthrough()

export const employeeAccessRequestInputSchema = z.object({
  targetType: z.enum(['ENTERPRISE_SUBSCRIPTION', 'PLATFORM_EMPLOYEE']),
  subscriptionId: resourceId.nullable().optional(), employeeId: resourceId.nullable().optional(),
  reason: z.string().min(1).max(2_000), requestedCapabilities: z.array(resourceId).max(32).optional(),
}).strict().superRefine((value, context) => {
  if (value.targetType === 'ENTERPRISE_SUBSCRIPTION' && !value.subscriptionId) context.addIssue({ code: z.ZodIssueCode.custom, path: ['subscriptionId'], message: 'subscriptionId is required' })
  if (value.targetType === 'PLATFORM_EMPLOYEE' && !value.employeeId) context.addIssue({ code: z.ZodIssueCode.custom, path: ['employeeId'], message: 'employeeId is required' })
})

export type PlatformEmployeeCapability = z.infer<typeof platformEmployeeCapabilitySchema>
export type PlatformEmployee = z.infer<typeof platformEmployeeSchema>
export type PlatformEmployeeCatalogEntry = Pick<PlatformEmployee, 'employeeId' | 'name' | 'position' | 'avatar' | 'avatarAsset' | 'description'> & {
  capabilities: Pick<PlatformEmployeeCapability, 'id' | 'name' | 'description'>[]
}
export type PlatformEmployeePage = z.infer<typeof platformEmployeePageSchema>
export type EmployeeAccessRequest = z.infer<typeof employeeAccessRequestSchema>
export type EmployeeAccessRequestInput = z.infer<typeof employeeAccessRequestInputSchema>

export const enterpriseOrganizationSchema = enterpriseOverviewSchema.extend({
  departments: z.array(z.object({
    id: z.string(), name: z.string(), parentId: nullableText,
    leaderId: nullableText, sortOrder: z.number().int(),
  }).passthrough()),
  members: z.array(z.object({
    id: z.string(), userId: z.string(), name: z.string(),
    departmentId: nullableText, position: nullableText, avatar: nullableText, avatarAsset: avatarAssetSchema.nullable().optional(),
  }).passthrough()),
  grants: z.array(z.object({
    id: z.string(), subscriptionId: z.string(), memberId: nullableText,
    departmentId: nullableText, expiresAt: nullableText,
  }).passthrough()),
})

// Keep platform metadata and source untouched; never normalize Markdown or review states.
export const skillVersionSchema = z.object({
  id: z.string(), capabilityId: z.string(), scope: z.string(),
  version: z.string(), status: z.string(),
  parentVersionId: nullableText.optional(), enterpriseId: nullableText.optional(),
  ownerId: nullableText.optional(), submittedAt: nullableText.optional(),
  enterpriseReviewedAt: nullableText.optional(), rejectionReason: nullableText.optional(),
  changeSummary: nullableText.optional(), createdAt: z.string().optional(),
  updatedAt: z.string().optional(), content: z.string().optional(),
}).passthrough()

export const personalSkillVersionRequestSchema = z.object({
  capabilityId: resourceId, parentVersionId: resourceId,
  content: skillContent,
  changeSummary: z.string().trim().optional(),
}).strict()
export const personalSkillSubmissionResponseSchema = skillVersionSchema.extend({
  id: z.string().min(1), capabilityId: z.string().min(1),
  parentVersionId: z.string().min(1), enterpriseId: z.string().min(1),
  ownerId: z.string().min(1), scope: z.literal('PERSONAL'),
  version: z.string().min(1),
  status: z.enum(['PENDING_ENTERPRISE_REVIEW', 'ENTERPRISE_APPROVED', 'ENTERPRISE_REJECTED']),
  submittedAt: z.string().min(1), enterpriseReviewedAt: nullableText,
  rejectionReason: nullableText, changeSummary: nullableText,
  createdAt: z.string().min(1), updatedAt: z.string().min(1),
  content: skillContent,
}).strip()
export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/)
export const skillVersionQuerySchema = z.object({
  capabilityId: resourceId, status: z.string().min(1).optional(),
}).strict()
export const skillVersionReviewQuerySchema = z.object({
  status: z.enum(['PENDING_ENTERPRISE_REVIEW', 'ENTERPRISE_APPROVED', 'ENTERPRISE_REJECTED']).optional(),
  capabilityId: resourceId.optional(), page: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict()
export const skillVersionReviewRequestSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']), comment: z.string().trim().max(2_000).optional(),
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
}).strict().refine(value => value.decision !== 'REJECT' || Boolean(value.comment?.trim()), {
  message: 'REJECT requires a nonempty comment', path: ['comment'],
})
export const skillVersionIdSchema = resourceId
export const skillVersionListSchema = z.array(skillVersionSchema)
export const skillVersionReviewPageSchema = z.object({
  total: count, page: z.number().int().min(1), limit: z.number().int().min(1).max(100),
  items: skillVersionListSchema,
}).passthrough()

export type EnterpriseOverview = z.infer<typeof enterpriseOverviewSchema>
export type EnterpriseOrganization = z.infer<typeof enterpriseOrganizationSchema>
export type SkillVersion = z.infer<typeof skillVersionSchema>
export type PersonalSkillVersionRequest = z.infer<typeof personalSkillVersionRequestSchema>
export type SkillVersionQuery = z.infer<typeof skillVersionQuerySchema>
export type SkillVersionReviewQuery = z.infer<typeof skillVersionReviewQuerySchema>
export type SkillVersionReviewRequest = z.infer<typeof skillVersionReviewRequestSchema>
export type SkillVersionReviewPage = z.infer<typeof skillVersionReviewPageSchema>
