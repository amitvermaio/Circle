import { ArrowLeftIcon, ChatCircleIcon, ChatsCircleIcon, SignOutIcon, UserCircleIcon, UserPlusIcon, UsersIcon } from '@phosphor-icons/react'
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { Link, NavLink, Outlet, useMatch, useNavigate } from 'react-router'

import { Logo } from '@/components/logo'
import { ThemeSwitcher } from '@/components/theme-switcher'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { logout, type AuthenticatedUser } from '@/features/auth/auth.api'
import { ChatRoom } from '@/features/chats/chat-room'
import { listRoomRequests, listRooms, roomName, type Room, type RoomRequest } from '@/features/chats/chats.api'
import { GroupSettingsDialog, NewGroupDialog } from '@/features/chats/group-dialogs'
import { NewChatDialog } from '@/features/chats/new-chat-dialog'
import { StoriesStrip } from '@/features/stories/stories-strip'
import { ApiError, getAuthToken } from '@/lib/api'
import { connectSocket, disconnectSocket, type RoomMessage } from '@/lib/socket'
import { cn } from '@/lib/utils'

export type RequestsContext = {
  requests: RoomRequest[]
  loading: boolean
  error: string
  retry: () => void
  onResolved: (roomId: string, acceptedRoom?: Room) => void
}

type RoomListChange =
  | { roomId: string; message: NonNullable<Room['lastMessage']>; increment: boolean }
  | { roomId: string }

function includesMessage(preview: Room['lastMessage'], message: NonNullable<Room['lastMessage']>) {
  return preview && (preview.timestamp > message.timestamp ||
    (preview.timestamp === message.timestamp && preview.senderId === message.senderId && preview.text === message.text))
}

function applyRoomListChange(room: Room, change: RoomListChange): Room {
  if (!('message' in change)) return { ...room, unreadCount: 0 }

  return {
    ...room,
    lastMessage: !room.lastMessage || change.message.timestamp >= room.lastMessage.timestamp
      ? change.message
      : room.lastMessage,
    unreadCount: (room.unreadCount ?? 0) + Number(change.increment),
  }
}

export function ChatsPage({ user, onLogout }: { user: AuthenticatedUser; onLogout: () => void }) {
  const { userId: currentUserId } = user
  const accountName = user.name.trim() || user.username
  const navigate = useNavigate()
  const roomId = useMatch('/chats/:roomId')?.params.roomId
  const viewingProfile = !!useMatch('/profile')
  const viewingRequests = !!useMatch('/requests')
  const [requests, setRequests] = useState<RoomRequest[]>([])
  const [requestsLoading, setRequestsLoading] = useState(true)
  const [requestsError, setRequestsError] = useState('')
  const [confirmingLogout, setConfirmingLogout] = useState(false)
  const [busy, setBusy] = useState(false)
  const [rooms, setRooms] = useState<Room[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [creating, setCreating] = useState<'direct' | 'group' | null>(null)
  const [settingsRoomId, setSettingsRoomId] = useState<string>()
  const roomListChanges = useRef<RoomListChange[] | null>(null)
  const serverPreviews = useRef(new Map<string, Room['lastMessage']>())
  const seenMessages = useRef(new Set<string>())
  const selectedRoom = rooms.find((room) => room.roomId === roomId)
  const contacts = [...new Map(rooms.flatMap((room) => room.type === 'direct' && room.directUser
    ? [[room.directUser.userId, room.directUser] as const] : [])).values()]

  const connectedContacts = contacts.filter(({ userId }) =>
    rooms.some((room) => room.type === 'direct' && room.status !== 'pending' && room.directUser?.userId === userId))

  useEffect(() => {
    const controller = new AbortController()
    let inFlight = false
    async function refreshRequests() {
      if (inFlight || controller.signal.aborted) return
      inFlight = true
      try {
        const { rooms } = await listRoomRequests(controller.signal)
        if (controller.signal.aborted) return
        setRequests(rooms)
        setRequestsError('')
      } catch (failure) {
        if (!controller.signal.aborted) {
          setRequestsError(failure instanceof ApiError ? failure.message : 'Could not load message requests.')
        }
      } finally {
        inFlight = false
        if (!controller.signal.aborted) setRequestsLoading(false)
      }
    }
    void refreshRequests()
    // New requests do not emit a membership event. Check for arrivals and preview updates.
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshRequests()
    }, 10_000)
    window.addEventListener('focus', refreshRequests)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshRequests)
    }
  }, [attempt, viewingRequests])

  function updateRoomList(change: RoomListChange) {
    roomListChanges.current?.push(change)
    setRooms((current) => current.map((room) => room.roomId === change.roomId
      ? applyRoomListChange(room, change)
      : room))
  }

  useLayoutEffect(() => {
    if (roomId) updateRoomList({ roomId })
  }, [roomId])

  const receiveSidebarMessage = useEffectEvent((message: RoomMessage) => {
    const { roomId: messageRoomId, messageId, senderId, timestamp, text } = message
    if (seenMessages.current.has(messageId)) return
    seenMessages.current.add(messageId)
    if (seenMessages.current.size > 256) {
      const oldest = seenMessages.current.values().next().value
      if (oldest !== undefined) seenMessages.current.delete(oldest)
    }
    const preview = { text: Array.from(text ?? '').slice(0, 160).join(''), senderId, timestamp }
    if (includesMessage(serverPreviews.current.get(messageRoomId), preview)) return
    updateRoomList({ roomId: messageRoomId, message: preview, increment: senderId !== currentUserId && messageRoomId !== roomId })
  })

  const applyRoomList = useEffectEvent((listed: Room[], changes: RoomListChange[]) => {
    serverPreviews.current = new Map(listed.map((room) => [room.roomId, room.lastMessage]))
    const byId = new Map(listed.map((room) => [room.roomId, room]))
    // Replay changes that arrived while this request was in flight, unless the snapshot already includes them.
    for (const change of changes) {
      const room = byId.get(change.roomId)
      if (room && (!('message' in change) || !includesMessage(serverPreviews.current.get(change.roomId), change.message))) {
        byId.set(change.roomId, applyRoomListChange(room, change))
      }
    }
    setRooms(Array.from(byId.values(), (room) => room.roomId === roomId
      ? { ...room, unreadCount: 0 }
      : room))
  })

  useEffect(() => {
    const controller = new AbortController()
    const changes: RoomListChange[] = []
    roomListChanges.current = changes
    void listRooms(controller.signal).then(({ rooms: listed }) => {
      if (controller.signal.aborted) return
      applyRoomList(listed, changes)
      setError('')
      setLoading(false)
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setError(error instanceof ApiError ? error.message : 'Could not load chats.')
      setLoading(false)
    }).finally(() => {
      if (roomListChanges.current === changes) roomListChanges.current = null
    })
    return () => {
      controller.abort()
      if (roomListChanges.current === changes) roomListChanges.current = null
    }
  }, [attempt])

  useEffect(() => {
    const token = getAuthToken()
    if (!token) return
    let socket: ReturnType<typeof connectSocket>
    try {
      socket = connectSocket(token)
    } catch {
      return
    }
    function refreshRooms() {
      setAttempt((value) => value + 1)
    }
    function onMembership(update: { roomId: string; userId: string; action: 'join' | 'leave' }) {
      if (update.action === 'leave' && update.userId === currentUserId) {
        setRooms((current) => current.filter((room) => room.roomId !== update.roomId))
        if (roomId === update.roomId) {
          setSettingsRoomId(undefined)
          navigate('/chats', { replace: true })
        }
      }
      refreshRooms()
    }
    const onNewMessage = (message: RoomMessage) => receiveSidebarMessage(message)
    socket.on('new_message', onNewMessage)
    socket.on('connect', refreshRooms)
    socket.on('update_membership', onMembership)
    return () => {
      socket.off('new_message', onNewMessage)
      socket.off('connect', refreshRooms)
      socket.off('update_membership', onMembership)
    }
  }, [currentUserId, navigate, roomId])

  function updateRoom(room: Room) {
    setRooms((current) => {
      if (!current.some((item) => item.roomId === room.roomId)) return [room, ...current]
      return current.map((item) => item.roomId === room.roomId ? { ...item, ...room } : item)
    })
    setAttempt((value) => value + 1)
  }

  function onRequestResolved(roomId: string, acceptedRoom?: Room) {
    setRequests((current) => current.filter((room) => room.roomId !== roomId))
    if (acceptedRoom) updateRoom(acceptedRoom)
    else setAttempt((value) => value + 1)
  }

  function openRoom(room: Room) {
    setCreating(null)
    if (room.status === 'pending' && room.requestedBy !== currentUserId) {
      setAttempt((value) => value + 1)
      navigate('/requests')
      return
    }
    updateRoom(room)
    navigate(`/chats/${encodeURIComponent(room.roomId)}`)
  }

  async function handleLogout() {
    setBusy(true)
    try {
      await logout()
    } catch {
      // The local session still needs to end if the server token has expired.
    } finally {
      disconnectSocket()
      onLogout()
    }
  }

  return (
    <main className="chat-workspace grid h-dvh grid-cols-1 grid-rows-[minmax(0,1fr)] overflow-hidden [--spacing:0.25rem] md:grid-cols-[300px_minmax(0,1fr)]">
      <aside aria-label="Chat sidebar" className={cn(
        'flex min-h-0 min-w-0 flex-col bg-card md:border-r md:border-border',
        (roomId || viewingProfile || viewingRequests) && 'hidden md:flex',
      )}>
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
          <h1 className="flex items-center gap-2 text-base font-semibold">
            <ChatsCircleIcon className="size-5" aria-hidden /> Chats
          </h1>
          <ThemeSwitcher className="size-8 [&_svg]:size-4" />
        </header>
        <div aria-label="Chat sidebar content" className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain [scrollbar-width:thin]">
          <StoriesStrip contacts={contacts} />
          <div className="space-y-2 border-b border-border p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">Conversations</h2>
              <Button asChild variant="ghost" size="sm" className="gap-2 px-2">
                <NavLink to="/requests" className="aria-[current=page]:bg-accent aria-[current=page]:text-brand">
                  <UserPlusIcon className="size-4" aria-hidden /> Requests
                  {requests.length > 0 && (
                    <span aria-label={requests.length + ' pending'} className="rounded-full bg-accent px-2 text-xs tabular-nums text-brand">
                      {requests.length}
                    </span>
                  )}
                </NavLink>
              </Button>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="solid" onClick={() => setCreating('direct')}>New chat</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setCreating('group')}>New group</Button>
            </div>
          </div>
          {loading && <p role="status" className="p-4 text-sm text-muted-foreground">Loading chats…</p>}
          {error && (
            <div className="space-y-2 p-4">
              <p role="alert" className="text-sm text-destructive">{error}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => {
                setError('')
                setLoading(true)
                setAttempt(attempt + 1)
              }}>Retry</Button>
            </div>
          )}
          {!loading && !error && !rooms.length && (
            <div className="px-4 py-8">
              <ChatCircleIcon className="mb-3 size-5 text-muted-foreground" aria-hidden />
              <p className="text-sm font-semibold">No conversations yet</p>
              <p className="mt-1 text-sm text-muted-foreground">Start a new chat to find someone by username.</p>
            </div>
          )}
          {rooms.length > 0 && (
            <nav aria-label="Conversations">
              <ul className="space-y-1 px-4 py-2">
                {rooms.map((room) => (
                  <li key={room.roomId}>
                    <Button asChild variant="ghost" className="h-auto w-full justify-start gap-3 px-2 py-2 text-left aria-[current=page]:bg-[var(--chat-selection)] aria-[current=page]:text-brand">
                      <NavLink to={`/chats/${encodeURIComponent(room.roomId)}`} end>
                        <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border" aria-hidden>
                          {room.type === 'group' ? <UsersIcon /> : <ChatCircleIcon />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{roomName(room)}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {room.status === 'pending' ? <span className="text-brand">Pending</span> : room.lastMessage?.text || (room.type === 'group' ? `${room.participants.length} members` : room.directUser?.username ? `@${room.directUser.username}` : 'Direct chat')}
                          </span>
                        </span>
                        {room.roomId !== roomId && !!room.unreadCount && room.unreadCount > 0 && (
                          <span aria-label={`${room.unreadCount} unread`} className="shrink-0 rounded-full border border-brand/30 px-2 text-xs font-semibold text-brand tabular-nums">
                            {room.unreadCount}
                          </span>
                        )}
                      </NavLink>
                    </Button>
                  </li>
                ))}
              </ul>
            </nav>
          )}
        </div>
        <footer aria-label="Account" className="shrink-0 space-y-2 border-t border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {user.profilePhotoUrl ? (
              <img src={user.profilePhotoUrl} alt="" className="size-8 shrink-0 rounded-full object-cover" />
            ) : (
              <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full bg-accent text-xs font-semibold text-brand">
                {Array.from(accountName)[0]?.toLocaleUpperCase()}
              </span>
            )}
            <span className="min-w-0 truncate text-sm font-semibold" title={accountName}>{accountName}</span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Button asChild variant="ghost" size="sm" className="gap-2 border border-border px-2">
              <NavLink to="/profile" className="aria-[current=page]:bg-accent aria-[current=page]:text-brand"><UserCircleIcon className="size-4" aria-hidden />Profile</NavLink>
            </Button>
            <Button type="button" variant="ghost" size="sm"
              className="gap-2 border border-border px-2 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => setConfirmingLogout(true)} disabled={busy}>
              <SignOutIcon className="size-4" aria-hidden />Log out
            </Button>
          </div>
        </footer>
      </aside>
      {viewingProfile || viewingRequests ? (
        <Outlet context={{
          requests, loading: requestsLoading, error: requestsError,
          retry: () => setAttempt((value) => value + 1), onResolved: onRequestResolved,
        } satisfies RequestsContext} />
      ) : roomId ? (
        <section className="flex min-h-0 min-w-0 flex-col overflow-hidden">
          {selectedRoom ? (
            <ChatRoom key={roomId} roomId={roomId} room={selectedRoom} rooms={rooms} currentUserId={currentUserId}
              onOpenGroupSettings={() => setSettingsRoomId(roomId)} />
          ) : (
            <>
              <header className="bg-card flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
                <Button asChild variant="ghost" size="icon" className="size-8 md:hidden">
                  <Link to="/chats" aria-label="Back to chats"><ArrowLeftIcon aria-hidden /></Link>
                </Button>
                <h2 className="text-sm font-semibold">Conversation</h2>
              </header>
              <p className="p-4 text-sm text-muted-foreground">{loading ? 'Loading conversation…' : error || 'Conversation unavailable.'}</p>
            </>
          )}
        </section>
      ) : (
        <section className="hidden min-w-0 place-content-center justify-items-center gap-2 p-6 text-center md:grid">
          <h2><Logo className="gap-2 [&>svg]:size-7" wordmarkClassName="text-5xl" /></h2>
          <p className="text-sm text-muted-foreground">Select a conversation to start chatting.</p>
        </section>
      )}
      <ConfirmDialog
        open={confirmingLogout}
        title="Log out of Circle?"
        confirmLabel="Log out"
        busyLabel="Logging out"
        tone="neutral"
        busy={busy}
        onCancel={() => setConfirmingLogout(false)}
        onConfirm={handleLogout}
      />
      {creating === 'direct' && <NewChatDialog onClose={() => setCreating(null)} onOpenRoom={openRoom} />}
      {creating === 'group' && <NewGroupDialog contacts={connectedContacts} onClose={() => setCreating(null)} onRoomChanged={openRoom} />}
      {settingsRoomId && selectedRoom?.type === 'group' && settingsRoomId === selectedRoom.roomId && (
        <GroupSettingsDialog key={settingsRoomId} room={selectedRoom} currentUserId={currentUserId} contacts={connectedContacts}
          onClose={() => setSettingsRoomId(undefined)} onRoomChanged={updateRoom} />
      )}
    </main>
  )
}
