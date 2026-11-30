export const PUBLIC_CONVERSATION = 'room:general'

export function privateConversationId(firstUserId, secondUserId) {
  const participants = [firstUserId, secondUserId].sort()
  return `dm:${participants.join(':')}`
}
