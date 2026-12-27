// サーバと画面で共有する、APIの型定義

export type Role = 'admin' | 'user'
export type UserStatus = 'pending' | 'approved' | 'rejected' | 'suspended'

export interface User {
  id: number
  loginId: string
  displayName: string
}

export interface Me extends User {
  role: Role
  maxFileMb: number
}

export interface AdminUser extends User {
  role: Role
  status: UserStatus
  createdAt: number
}

/** 共有ファイル全体の使用量と上限(バイト) */
export interface StorageUsage {
  used: number
  total: number
}

export interface Attachment {
  id: string
  name: string
  size: number
  /** 画面内で表示・再生してよい形式だけ image / audio になる */
  view: 'image' | 'audio' | 'file'
}

export interface Message {
  id: number
  channelId: number
  user: User
  kind: 'text' | 'system'
  body: string
  createdAt: number
  clientId: string | null
  edited: boolean
  /** trueなら、本文と添付は空 */
  deleted: boolean
  /** 編集・削除のたびに増える。大きいほうが新しい */
  rev: number
  attachments: Attachment[]
}

export interface Channel {
  id: number
  /** 空文字なら名前なし(画面では相手の名前を表示) */
  name: string
  createdAt: number
  /** 名前の変更と、メンバーを外す操作ができる人 */
  ownerId: number
  members: User[]
  unread: number
  lastMessage: Message | null
}

export interface SearchResult {
  channel: { id: number; name: string; members: User[] }
  message: Message
}

export type ServerEvent =
  | { type: 'message'; message: Message }
  | { type: 'message-changed'; message: Message }
  | { type: 'channels' }
  | { type: 'read'; channelId: number }
  | { type: 'admin' }
