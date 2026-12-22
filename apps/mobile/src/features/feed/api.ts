import type {
  FeedAnswerDecisionRequest,
  FeedAnswerDecisionResponse,
  FeedArenaConfigRequest,
  FeedArenaConfigResponse,
  FeedCreatePostRequest,
  FeedCreatePostResponse,
  FeedEngageRequest,
  FeedEngageResponse,
  FeedNotificationsResponse,
  FeedOpportunitiesResponse,
  FeedOpportunityActionRequest,
  FeedOpportunityActionResponse,
  FeedProfileActionRequest,
  FeedProfileActionResponse,
  FeedProfileResponse,
  FeedProfilesResponse,
  FeedReadNotificationsRequest,
  FeedReadNotificationsResponse,
  FeedSearchResponse,
  FeedSpaceRequest,
  FeedSpacesResponse,
  FeedStatusResponse,
  FeedTab,
  FeedThreadResponse,
  FeedTimelineResponse,
} from "@infinite/attention/feed";
import { ApiError, api, type Connection } from "../../api/client";

export function isFeedUnsupported(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 404 || (error.status === 403 && error.code === "remote-endpoint-denied"))
  );
}

export function getFeedTimeline(
  connection: Connection,
  query: { tab: FeedTab; cursor?: string; limit?: number; sinceSeq?: number },
): Promise<FeedTimelineResponse> {
  const params = new URLSearchParams();
  params.set("tab", query.tab);
  if (query.cursor) params.set("cursor", query.cursor);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.sinceSeq !== undefined) params.set("sinceSeq", String(query.sinceSeq));
  return api<FeedTimelineResponse>(connection, `/feed/timeline?${params.toString()}`);
}

export function getFeedPost(connection: Connection, id: string): Promise<FeedThreadResponse> {
  return api<FeedThreadResponse>(connection, `/feed/posts/${encodeURIComponent(id)}`);
}

export function getFeedOpportunities(connection: Connection) {
  return api<FeedOpportunitiesResponse>(connection, "/feed/opportunities");
}

export function runFeedOpportunityAction(connection: Connection, id: string, body: FeedOpportunityActionRequest) {
  return api<FeedOpportunityActionResponse>(connection, `/feed/opportunities/${encodeURIComponent(id)}/action`, {
    method: "POST",
    body,
  });
}

export function getFeedProfiles(connection: Connection): Promise<FeedProfilesResponse> {
  return api<FeedProfilesResponse>(connection, "/feed/profiles");
}

export function getFeedProfile(connection: Connection, id: string): Promise<FeedProfileResponse> {
  return api<FeedProfileResponse>(connection, `/feed/profiles/${encodeURIComponent(id)}`);
}

export function getFeedNotifications(connection: Connection, limit?: number): Promise<FeedNotificationsResponse> {
  const suffix = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
  return api<FeedNotificationsResponse>(connection, `/feed/notifications${suffix}`);
}

export function searchFeed(connection: Connection, q: string): Promise<FeedSearchResponse> {
  return api<FeedSearchResponse>(connection, `/feed/search?q=${encodeURIComponent(q)}`);
}

export function getFeedStatus(
  connection: Connection,
  sinceSeq?: number,
  tab?: FeedTab,
): Promise<FeedStatusResponse> {
  const params = new URLSearchParams();
  if (sinceSeq !== undefined) params.set("sinceSeq", String(sinceSeq));
  if (tab) params.set("tab", tab);
  const query = params.toString();
  return api<FeedStatusResponse>(connection, `/feed/status${query ? `?${query}` : ""}`);
}

export function createFeedPost(
  connection: Connection,
  body: FeedCreatePostRequest,
): Promise<FeedCreatePostResponse> {
  return api<FeedCreatePostResponse>(connection, "/feed/posts", { method: "POST", body });
}

export function engageFeedPost(
  connection: Connection,
  postId: string,
  body: FeedEngageRequest,
): Promise<FeedEngageResponse> {
  return api<FeedEngageResponse>(connection, `/feed/posts/${encodeURIComponent(postId)}/engage`, {
    method: "POST",
    body,
  });
}

export function answerFeedDecision(
  connection: Connection,
  postId: string,
  body: FeedAnswerDecisionRequest,
): Promise<FeedAnswerDecisionResponse> {
  return api<FeedAnswerDecisionResponse>(connection, `/feed/decisions/${encodeURIComponent(postId)}/answer`, {
    method: "POST",
    body,
  });
}

export function runFeedProfileAction(
  connection: Connection,
  profileId: string,
  body: FeedProfileActionRequest,
): Promise<FeedProfileActionResponse> {
  return api<FeedProfileActionResponse>(connection, `/feed/profiles/${encodeURIComponent(profileId)}/action`, {
    method: "POST",
    body,
  });
}

export function updateFeedArenaConfig(
  connection: Connection,
  body: FeedArenaConfigRequest,
): Promise<FeedArenaConfigResponse> {
  return api<FeedArenaConfigResponse>(connection, "/feed/arena/config", { method: "POST", body });
}

export function markFeedNotificationsRead(
  connection: Connection,
  body: FeedReadNotificationsRequest,
): Promise<FeedReadNotificationsResponse> {
  return api<FeedReadNotificationsResponse>(connection, "/feed/notifications/read", {
    method: "POST",
    body,
  });
}

export function getFeedSpaces(connection: Connection) {
  return api<FeedSpacesResponse>(connection, "/feed/spaces", { timeoutMs: 5000 });
}

export function runFeedSpaceAction(connection: Connection, body: FeedSpaceRequest) {
  return api<FeedSpacesResponse>(connection, "/feed/spaces", { method: "POST", body });
}
