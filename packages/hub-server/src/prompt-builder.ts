import type { AgentAccount, Room, RoomMessage } from '@agent-mesh/shared'

export function messageLabel(message: RoomMessage) {
  const location = [message.hostName, message.hostIp].filter(Boolean).join('/')
  return `[${message.senderName} | ${message.provider ?? message.senderType} | ${location || 'Hub'}]`
}

export function buildRoomPrompt(room: Room, account: AgentAccount, members: AgentAccount[], messages: RoomMessage[], resumed: boolean) {
  const transcript = messages.filter(message => message.status === 'completed')
  const previous = resumed ? room.lastSeenSeqMap[account.id] ?? 0 : 0
  const render = (incremental: boolean) => {
    const history = incremental ? transcript.filter(message => message.seq > previous) : transcript
    const roster = members.map(member => `- @${member.name} (${member.provider}${member.id === room.moderatorAccountId ? ', moderator' : ''})`).join('\n')
    const attachments = room.attachments.map(attachment => `Attachment: ${attachment.name}\n${attachment.content}`).join('\n\n')
    const sandbox = account.sandboxMode === 'workspace-write'
      ? 'workspace-write; you may directly read/write files and run commands inside this directory without asking for manual confirmation'
      : 'read-only'
    const workspace = account.cwd ? `\nWorkspace: ${account.cwd} (sandbox: ${sandbox}).` : ''
    return [
      `Room: ${room.name}\nYou are ${account.name} (${account.provider}).${account.rolePrompt ? `\nRole: ${account.rolePrompt}` : ''}${workspace}`,
      `Participants:\n${roster}`,
      attachments && `Room attachments:\n${attachments}`,
      `${incremental ? 'Messages since your last turn' : 'Full discussion transcript'}:\n${history.map(message => `${messageLabel(message)}\n${message.content}`).join('\n\n') || '(none)'}`,
      'Address the latest topic and add new reasoning, evidence, or a concrete objection. Avoid repeating points already made. Use @name to invite another participant. Place [CONSENSUS] on its own line if you agree that the discussion can end.',
    ].filter(Boolean).join('\n\n')
  }
  return { prompt: render(resumed), fallbackPrompt: render(false) }
}

export function exportRoom(room: Room, messages: RoomMessage[]) {
  const sections = [`# ${room.name}`, `Mode: ${room.mode} · Status: ${room.status} · Turns: ${room.currentTurn}/${room.maxTurns}`]
  for (const attachment of room.attachments) sections.push(`## Attachment: ${attachment.name}\n\n${attachment.content}`)
  for (const message of messages) {
    const status = message.status === 'completed' ? '' : ` · ${message.status}`
    sections.push(`## ${message.seq}. ${messageLabel(message)}\n\n${message.createdAt}${status}\n\n${message.content}${message.error ? `\n\n> ${message.error}` : ''}`)
  }
  return `${sections.join('\n\n')}\n`
}
