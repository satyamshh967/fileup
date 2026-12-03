export type DeviceType = 'desktop' | 'mobile' | 'tablet';

export interface User {
  id: string;
  username: string;
  name: string;
  email: string;
  avatarColor: string;
  createdAt?: number;
}

export interface Device {
  id: string;
  name: string;
  type: DeviceType;
  browser: string;
  os: string;
  ip?: string;
  status: 'online' | 'busy' | 'offline';
  lastSeen?: number;
  isSelected?: boolean;
  user?: User | null;
}

export type TransferStatus =
  | 'incoming'      // receiver: waiting for the user to accept or decline
  | 'pending'       // sender: connecting / waiting for the receiver to accept
  | 'transferring'
  | 'verifying'     // all chunks sent/received, checksum being verified
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';
export type TransferDirection = 'upload' | 'download';

export interface Transfer {
  id: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  totalChunks: number;
  transferredChunks: number;
  status: TransferStatus;
  direction: TransferDirection;
  peerId: string;
  peerName?: string;
  speed: number; // bytes per second
  eta: number; // seconds remaining
  isEncrypted: boolean;
  checksum?: string;
  error?: string;
  progressPercent: number;
  blobUrl?: string;
  startTime: number;
  endTime?: number;
  /** Receiver only: encrypted transfer whose key could not be derived from the current passphrase. */
  needsPassphrase?: boolean;
  /** Set when the file was gzip-compressed for transport and restored on arrival. */
  wasCompressed?: boolean;
}

export interface TransferManifest {
  version: 2;
  transferId: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  totalChunks: number;
  chunkSize: number;
  isEncrypted: boolean;
  /** Present when isEncrypted: per-transfer PBKDF2 salt (hex) and a key-check token (base64). */
  encryption?: { salt: string; verifier: string };
  /** Present when the payload is gzip of the original file. */
  compression?: { algorithm: 'gzip'; originalName: string; originalType: string; originalSize: number };
  senderName?: string;
}

export interface DiscoveredLANNode {
  service: string;
  hostname: string;
  platform: string;
  ips: string[];
  port: number;
  timestamp: number;
}

export interface SharedFileItem {
  id: string;
  name: string;
  size: number;
  type: string;
  extension: string;
  uploadedAt: string;
  badgeColor: string;
  folderCategory: 'files' | 'images' | 'documents' | 'projects' | 'design' | 'other';
  fileObj?: File;
  isStarred?: boolean;
  isDeleted?: boolean;
  /** Name of the device the file was received from (absent for local uploads). */
  receivedFrom?: string;
  /** Verified SHA-256 (hex) when known. */
  checksum?: string;
}
