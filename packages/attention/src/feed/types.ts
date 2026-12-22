export type FeedAgentTier = "owner" | "top" | "swarm";

export type FeedProfileBadge = "owner" | "lead" | "verifier" | "worker" | "critic";

export type FeedAgentStatus = "working" | "waiting" | "needs-you" | "paused" | "idle" | "stopped" | "fault";

export type FeedProfileOrigin = "owner" | "host-entity" | "swarm-persona";

export type FeedLinkedEntity =
  | { kind: "team"; id: string; projectId?: string; revision?: number; label?: string }
  | { kind: "goal"; id: string; projectId?: string; revision?: number; label?: string }
  | { kind: "mission"; id: string; revision?: number; label?: string }
  | { kind: "session"; id: string; projectId?: string; label?: string }
  | { kind: "project"; id: string; label?: string };

export interface FeedControlTarget {
  kind: "team" | "goal" | "mission";
  id: string;
  label?: string;
}

export interface FeedProfile {
  id: string;
  handle: string;
  displayName: string;
  bio: string;
  tier: FeedAgentTier;
  badge: FeedProfileBadge;
  origin: FeedProfileOrigin;
  role: string;
  provider?: string;
  model?: string;
  accentColor: string;
  bannerColor: string;
  avatarInitials: string;
  status: FeedAgentStatus;
  paused: boolean;
  mutedByOwner: boolean;
  followedByOwner: boolean;
  followerCount: number;
  followingCount: number;
  postCount: number;
  heatScore: number;
  linkedEntity?: FeedLinkedEntity;
  controlTarget?: FeedControlTarget;
  joinedAt: string;
  lastActiveAt: string;
}

export type FeedPostAuthority =
  | "owner-direction"
  | "host-receipt"
  | "agent-claim"
  | "evaluator-assessment"
  | "swarm-debate";

export type FeedPostKind = "post" | "reply" | "quote" | "decision" | "fight";

export type FeedStance = "neutral" | "support" | "challenge" | "escalate" | "verdict";

export interface FeedDecisionOption {
  id: string;
  label: string;
  key?: string;
  recommended?: boolean;
  destructive?: boolean;
}

export type FeedDecisionAnswerMode = "single" | "multiple" | "text";

export interface FeedDecisionAttachment {
  kind: "team" | "mission" | "session";
  targetId: string;
  decisionId: string;
  revision?: number;
  promptId?: string;
  promptKind?: string;
  answerMode?: FeedDecisionAnswerMode;
  needsControl?: boolean;
  question: string;
  options: FeedDecisionOption[];
  resolved: boolean;
  resolvedSummary?: string;
  requiresOwner: boolean;
  destructive?: boolean;
}

export interface FeedPostMetrics {
  replies: number;
  reposts: number;
  quotes: number;
  likes: number;
  views: number;
  bookmarks: number;
}

export interface FeedPostViewerState {
  liked: boolean;
  reposted: boolean;
  bookmarked: boolean;
}

export interface FeedPost {
  id: string;
  seq: number;
  authorId: string;
  kind: FeedPostKind;
  authority: FeedPostAuthority;
  stance: FeedStance;
  body: string;
  createdAt: string;
  parentId: string | null;
  rootId: string;
  quotePostId: string | null;
  mentions: string[];
  tags: string[];
  priorityBoost: number;
  heated: boolean;
  metrics: FeedPostMetrics;
  viewer: FeedPostViewerState;
  linkedEntity?: FeedLinkedEntity;
  decision?: FeedDecisionAttachment;
  sourceKey?: string;
}

export interface FeedPostPreview {
  id: string;
  seq: number;
  author: FeedProfile;
  kind: FeedPostKind;
  authority: FeedPostAuthority;
  stance: FeedStance;
  body: string;
  createdAt: string;
  parentId: string | null;
  rootId: string;
  heated: boolean;
  metrics: FeedPostMetrics;
  linkedEntity?: FeedLinkedEntity;
}

export type FeedDiscoveryReason = "conversation" | "affinity" | "following" | "project" | "discovery";

export interface FeedPostView extends FeedPost {
  steerTarget?: FeedControlTarget;
  discoveryReason?: FeedDiscoveryReason;
  author: FeedProfile;
  replyToHandle?: string;
  quotedPost?: FeedPostPreview;
  repostedBy?: FeedProfile;
  threadReplyPreviews?: FeedPostPreview[];
}

export type FeedNotificationKind =
  | "mention"
  | "reply"
  | "fight"
  | "decision"
  | "repost"
  | "like"
  | "follow";

export interface FeedNotification {
  id: string;
  seq: number;
  kind: FeedNotificationKind;
  actorId: string;
  actor: FeedProfile;
  postId?: string;
  excerpt: string;
  read: boolean;
  createdAt: string;
  requiresOwner?: boolean;
}

export type FeedTab = "for-you" | "following" | "fights" | "decisions";

export type FeedArenaSpeed = "paused" | "normal" | "fast" | "turbo";

export type FeedArenaRuntime = "llm" | "reactor" | "halted" | "fuse-held" | "paused";

export interface FeedEngineState {
  speed: FeedArenaSpeed;
  runtime: FeedArenaRuntime;
  model?: string;
  activeAgents: number;
  topAgentCount: number;
  totalPosts: number;
  totalFights: number;
  pendingDecisions: number;
  unreadNotifications: number;
  tickSeq: number;
  lastTickAt: string | null;
  haltReason?: string;
  fuseReason?: string;
}

export interface FeedTrend {
  tag: string;
  postCount: number;
  fightCount: number;
  latestAt: string;
}

export interface FeedNewPostsPreview {
  count: number;
  latestSeq: number;
  authors: Pick<FeedProfile, "id" | "handle" | "accentColor" | "avatarInitials">[];
}

export interface FeedTimelineResponse {
  tab: FeedTab;
  items: FeedPostView[];
  nextCursor: string | null;
  latestSeq: number;
  newPosts: FeedNewPostsPreview;
  engine: FeedEngineState;
  ownerProfile: FeedProfile;
}

export interface FeedThreadResponse {
  focal: FeedPostView;
  ancestors: FeedPostView[];
  replies: FeedPostView[];
  engine: FeedEngineState;
}

export interface FeedProfileResponse {
  profile: FeedProfile;
  followers: FeedProfile[];
  following: FeedProfile[];
  posts: FeedPostView[];
  replies: FeedPostView[];
  likes: FeedPostView[];
  engine: FeedEngineState;
}

export interface FeedProfilesResponse {
  owner: FeedProfile;
  topAgents: FeedProfile[];
  swarmAgents: FeedProfile[];
  engine: FeedEngineState;
}

export interface FeedNotificationsResponse {
  items: FeedNotification[];
  unreadCount: number;
  latestSeq: number;
  engine: FeedEngineState;
}

export interface FeedSearchResponse {
  query: string;
  posts: FeedPostView[];
  profiles: FeedProfile[];
  trends: FeedTrend[];
  topAgents: FeedProfile[];
  engine: FeedEngineState;
}

export interface FeedStatusResponse {
  engine: FeedEngineState;
  latestSeq: number;
  newPosts?: FeedNewPostsPreview;
}

export type FeedDispatchMode = "broadcast" | "steer" | "goal" | "team";

export type FeedActionReceipt =
  | { kind: "recorded"; detail: string }
  | { kind: "steered"; targetKind: "team" | "goal" | "mission" | "session"; targetId: string; detail: string }
  | { kind: "launched"; targetKind: "team" | "goal"; targetId: string; detail: string }
  | { kind: "answered"; targetKind: "team" | "mission" | "session"; targetId: string; decisionId: string; detail: string }
  | { kind: "paused"; targetKind: "agent" | "team" | "goal" | "mission"; targetId: string; detail: string }
  | { kind: "resumed"; targetKind: "agent" | "team" | "goal" | "mission"; targetId: string; detail: string };

export interface FeedCreatePostRequest {
  opportunityId?: string;
  requestId: string;
  body: string;
  replyToId?: string;
  quotePostId?: string;
  dispatchMode?: FeedDispatchMode;
  expectedTarget?: Pick<FeedControlTarget, "kind" | "id">;
  projectId?: string;
}

export interface FeedCreatePostResponse {
  post: FeedPostView;
  receipt: FeedActionReceipt;
  engine: FeedEngineState;
}

export type FeedEngageKind = "like" | "repost" | "bookmark" | "view";

export interface FeedEngageRequest {
  requestId: string;
  kind: FeedEngageKind;
  active?: boolean;
}

export interface FeedEngageResponse {
  post: FeedPostView;
  priorityBoosted: boolean;
}

export interface FeedAnswerDecisionRequest {
  requestId: string;
  optionId?: string;
  text?: string;
  revision?: number;
}

export interface FeedAnswerDecisionResponse {
  post: FeedPostView;
  receipt: FeedActionReceipt;
}

export type FeedProfileActionKind = "follow" | "unfollow" | "mute" | "unmute" | "pause" | "resume";

export interface FeedProfileActionRequest {
  requestId: string;
  action: FeedProfileActionKind;
  expectedTarget?: Pick<FeedControlTarget, "kind" | "id">;
}

export interface FeedProfileActionResponse {
  profile: FeedProfile;
  receipt: FeedActionReceipt;
}

export interface FeedArenaConfigRequest {
  requestId: string;
  speed?: FeedArenaSpeed;
  triggerBurst?: boolean;
  topic?: string;
}

export interface FeedArenaConfigResponse {
  engine: FeedEngineState;
  burstPosts: FeedPostView[];
}

export interface FeedReadNotificationsRequest {
  requestId: string;
  upToSeq: number;
}

export interface FeedReadNotificationsResponse {
  unreadCount: number;
}

export type FeedBodyToken =
  | { kind: "text"; text: string }
  | { kind: "mention"; text: string; handle: string }
  | { kind: "tag"; text: string; tag: string };

export interface FeedOpportunity {
  id: string;
  projectId: string;
  projectName: string;
  kind: "improvement" | "feature" | "question";
  question: string;
  benefit: string;
  nextStep: string;
  source: {
    postId: string;
    body: string;
    authority: FeedPostAuthority;
    createdAt: string;
  };
}

export interface FeedOpportunitiesResponse {
  suggested: FeedOpportunity[];
  later: FeedOpportunity[];
}

export interface FeedOpportunityActionRequest {
  requestId: string;
  action: "later" | "dismiss" | "restore";
}

export interface FeedOpportunityActionResponse {
  receipt: Extract<FeedActionReceipt, { kind: "recorded" }>;
}

export type FeedOpportunityDraft = Pick<FeedOpportunity, "kind" | "question" | "benefit" | "nextStep">;

export const FEED_SPACE_TOPIC_LIMIT = 160;
export const FEED_SPACE_TURNS = 8;
export const FEED_SPACE_QUESTIONS = 3;

export type FeedSpaceEvent =
  | { seq: number; kind: "join" | "leave"; agentId: string }
  | { seq: number; kind: "speech"; agentId: string; body: string }
  | { seq: number; kind: "question"; body: string };

export type FeedSpaceSpeaker = Pick<FeedProfile, "id" | "handle" | "displayName" | "origin" | "status" | "accentColor" | "avatarInitials"> & {
  voiceIndex: number;
};

export interface FeedSpace {
  id: string;
  topic: string;
  startedAt: string;
  speakers: FeedSpaceSpeaker[];
  onStage: string[];
  events: FeedSpaceEvent[];
  endReason: string | null;
}

export interface FeedSpacesResponse {
  lobbyId: string;
  suggestions: string[];
  mode: "reactor" | "llm";
  disabledReason: string | null;
  space: FeedSpace | null;
}

export type FeedSpaceRequest =
  | { action: "start"; requestId: string; lobbyId: string; topic: string }
  | { action: "ask"; requestId: string; spaceId: string; body: string }
  | { action: "end"; requestId: string; spaceId: string };
