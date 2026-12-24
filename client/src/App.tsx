import React, { useState, useEffect, useRef } from 'react';
import confetti from 'canvas-confetti';
import { Sidebar } from './components/Sidebar';
import { Header } from './components/Header';
import { FileGrid } from './components/FileGrid';
import { DeviceRadar } from './components/DeviceRadar';
import { TransferManager } from './components/TransferManager';
import { FileDropzoneModal } from './components/FileDropzoneModal';
import { EncryptionModal } from './components/EncryptionModal';
import { DirectConnectModal } from './components/DirectConnectModal';
import { ShareModal } from './components/ShareModal';
import { FileDetailsPanel } from './components/FileDetailsPanel';
import { TransferWidget } from './components/TransferWidget';
import { QRCodeModal } from './components/QRCodeModal';
import { QRScannerModal } from './components/QRScannerModal';
import { AuthModal } from './components/AuthModal';
import { HelpSupportModal } from './components/HelpSupportModal';
import { ToastContainer, ToastMessage, ToastType } from './components/Toast';
import { IncomingTransferModal } from './components/IncomingTransferModal';
import { WebRTCManager, isSecureCryptoAvailable } from './services/webrtc';
import { signalingService, ConnectionStatus } from './services/signaling';
import { authService } from './services/auth';
import { cryptoService } from './services/crypto';
import { storageService } from './services/storage';
import { gzipFile } from './services/compression';
import { extensionOf } from './utils/format';
import { Device, Transfer, SharedFileItem, User } from './types';
import { UploadCloud } from 'lucide-react';

const getDeviceInfo = (): Device => {
  let id = localStorage.getItem('fileup_device_id');
  if (!id) {
    id = `dev_${Math.random().toString(36).substring(2, 9)}`;
    localStorage.setItem('fileup_device_id', id);
  }

  const ua = navigator.userAgent;
  let browser = 'Chrome';
  if (ua.includes('Firefox')) browser = 'Firefox';
  else if (ua.includes('Safari') && !ua.includes('Chrome')) browser = 'Safari';
  else if (ua.includes('Edg')) browser = 'Edge';

  let os = 'Windows';
  if (ua.includes('Mac')) os = 'macOS';
  else if (ua.includes('Linux')) os = 'Linux';
  else if (ua.includes('Android')) os = 'Android';
  else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS';

  const type = (ua.includes('Mobile') || ua.includes('Android') || ua.includes('iPhone')) ? 'mobile' : 'desktop';

  let name = localStorage.getItem('fileup_device_name');
  if (!name) {
    name = `${os} ${browser} (${id.substring(4, 7)})`;
    localStorage.setItem('fileup_device_name', name);
  }

  return { id, name, type, browser, os, status: 'online' };
};

const LOCAL_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];

/** Pairing info carried in a QR/link: ?peer=<deviceId>&signal=<host:port>. */
function parsePairingUrl(raw: string): { peerId?: string; signal?: { host: string; port: number } } | null {
  try {
    const url = new URL(raw, window.location.href);
    const peerId = url.searchParams.get('peer') || undefined;
    const signalParam = url.searchParams.get('signal');
    let signal: { host: string; port: number } | undefined;
    if (signalParam) {
      const [host, port] = signalParam.split(':');
      if (host) signal = { host, port: Number(port) || 3001 };
    } else if (peerId && !LOCAL_HOSTNAMES.includes(url.hostname)) {
      // Default: the signaling server runs on the host that served the app.
      signal = { host: url.hostname, port: 3001 };
    }
    return peerId || signal ? { peerId, signal } : null;
  } catch {
    return null;
  }
}

// Captured once at startup, then removed from the address bar.
const initialPairing = parsePairingUrl(window.location.href);
if (initialPairing) window.history.replaceState(null, '', window.location.pathname);

export const App: React.FC = () => {
  const [localDevice] = useState<Device>(getDeviceInfo());
  const [currentTab, setCurrentTab] = useState<string>('my-drive');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [activeFilter, setActiveFilter] = useState<string>('all');
  const [isSignalingConnected, setIsSignalingConnected] = useState<boolean>(false);
  const [isEncrypted, setIsEncrypted] = useState<boolean>(false);

  // Selected file and inspector panel
  const [selectedFile, setSelectedFile] = useState<SharedFileItem | null>(null);
  const [isInfoPanelOpen, setIsInfoPanelOpen] = useState<boolean>(false);

  // Mobile Drawer State (Item 3 & 20)
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState<boolean>(false);

  // Toast Notification System (Item 12 & 13)
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const addToast = (type: ToastType, title: string, message?: string) => {
    const id = `t-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    setToasts((prev) => [...prev, { id, type, title, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  };

  const dismissToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  // Authentication State
  const [currentUser, setCurrentUser] = useState<User | null>(authService.getCurrentUser());
  const [isGuest, setIsGuest] = useState<boolean>(authService.isGuest());
  const [isAuthModalOpen, setIsAuthModalOpen] = useState<boolean>(!authService.isAuthenticated());

  // Modals
  const [isUploadModalOpen, setIsUploadModalOpen] = useState<boolean>(false);
  const [isEncryptionModalOpen, setIsEncryptionModalOpen] = useState<boolean>(false);
  const [isDirectConnectOpen, setIsDirectConnectOpen] = useState<boolean>(false);
  const [shareFileTarget, setShareFileTarget] = useState<SharedFileItem | null>(null);
  const [isQRModalOpen, setIsQRModalOpen] = useState<boolean>(false);
  const [qrFileTarget, setQrFileTarget] = useState<SharedFileItem | null>(null);
  const [isQRScannerOpen, setIsQRScannerOpen] = useState<boolean>(false);
  const [isHelpModalOpen, setIsHelpModalOpen] = useState<boolean>(false);

  // Discovered Peers
  const [devices, setDevices] = useState<Device[]>([]);
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<string[]>([]);
  const [isScanning, setIsScanning] = useState<boolean>(false);

  // Transfers
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [totalTransferredBytes, setTotalTransferredBytes] = useState<number>(0);

  // Drag-and-drop overlay
  const [isWindowDragging, setIsWindowDragging] = useState<boolean>(false);
  const [droppedFiles, setDroppedFiles] = useState<File[]>([]);

  // Library ("My Drive"): files sent or received on this device, persisted in IndexedDB.
  const [files, setFiles] = useState<SharedFileItem[]>([]);
  const [storageUsage, setStorageUsage] = useState<{ usage: number; quota: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    storageService
      .loadLibrary()
      .then((items) => {
        if (cancelled) return;
        setFiles((prev) => {
          const known = new Set(prev.map((f) => f.id));
          return [...prev, ...items.filter((i) => !known.has(i.id))];
        });
      })
      .catch((err) => console.warn('[Library] Could not load saved files:', err));
    void storageService.requestPersistence();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void storageService.estimateUsage().then(setStorageUsage);
  }, [files.length]);

  const persistNewFiles = (items: SharedFileItem[]) => {
    for (const item of items) {
      storageService.saveLibraryItem(item).catch(() => {
        addToast('error', 'Not saved on this device', `"${item.name}" could not be stored (storage full?). It stays available until you close this tab.`);
      });
    }
  };

  const patchFile = (fileId: string, patch: Partial<Omit<SharedFileItem, 'id' | 'fileObj'>>) => {
    setFiles((prev) => prev.map((f) => (f.id === fileId ? { ...f, ...patch } : f)));
    setSelectedFile((sel) => (sel?.id === fileId ? { ...sel, ...patch } : sel));
    void storageService.updateLibraryItem(fileId, patch).catch((err) => console.warn('[Library] Update failed:', err));
  };

  const rtcManagerRef = useRef<WebRTCManager | null>(null);
  const [pendingPairPeer, setPendingPairPeer] = useState<string | null>(initialPairing?.peerId ?? null);
  const [lanBaseUrl, setLanBaseUrl] = useState<string>(window.location.origin);
const transferStatusRef = useRef<Map<string, Transfer['status']>>(new Map());

  // Item 5: Dynamic Document Title
  useEffect(() => {
    const activeTransfers = transfers.filter((t) => t.status === 'transferring').length;
    let pageName = 'My Drive';
    if (currentTab === 'computers') pageName = 'Nearby Devices';
    else if (currentTab === 'transfers') pageName = 'Transfers';
    else if (currentTab === 'starred') pageName = 'Starred';
    else if (currentTab === 'trash') pageName = 'Trash';
    else if (currentTab === 'shared') pageName = 'Shared with me';
    else if (currentTab === 'recent') pageName = 'Recent';

    if (activeTransfers > 0) {
      document.title = `(${activeTransfers}) Syncing - ${pageName} - Drive P2P`;
    } else {
      document.title = `${pageName} - Drive P2P`;
    }
  }, [currentTab, transfers]);

  useEffect(() => {
    const rtc = new WebRTCManager(localDevice.id, {
      onTransferUpdate: (updatedTransfer) => {
        setTransfers((prev) => {
          const index = prev.findIndex((t) => t.id === updatedTransfer.id);
          if (index >= 0) {
            const updated = [...prev];
            updated[index] = updatedTransfer;
            return updated;
          }
          return [updatedTransfer, ...prev];
        });

        // Toast only on status transitions, not on every progress tick.
        const previous = transferStatusRef.current.get(updatedTransfer.id);
        if (previous === updatedTransfer.status) return;
        transferStatusRef.current.set(updatedTransfer.id, updatedTransfer.status);

        if (updatedTransfer.status === 'completed') {
          setTotalTransferredBytes((bytes) => bytes + updatedTransfer.fileSize);
          addToast(
            'success',
            updatedTransfer.direction === 'download' ? 'File received' : 'File delivered',
            `"${updatedTransfer.fileName}" arrived intact (SHA-256 verified).`
          );
          if (updatedTransfer.direction === 'download') {
            confetti({ particleCount: 90, spread: 70, origin: { y: 0.7 } });
          }
        } else if (updatedTransfer.status === 'failed') {
          addToast('error', 'Transfer failed', `"${updatedTransfer.fileName}": ${updatedTransfer.error || 'Unknown error'}`);
        } else if (updatedTransfer.status === 'paused' && updatedTransfer.error) {
          addToast('info', 'Transfer paused', `"${updatedTransfer.fileName}": ${updatedTransfer.error}`);
        } else if (updatedTransfer.status === 'cancelled' && previous && previous !== 'incoming') {
          addToast('info', 'Transfer cancelled', `"${updatedTransfer.fileName}": ${updatedTransfer.error || 'Cancelled'}`);
        }
      },
      onFileReceived: (transfer, file) => {
        const item: SharedFileItem = {
          id: `f-${transfer.id}`,
          name: file.name,
          size: file.size,
          type: file.type,
          extension: extensionOf(file.name),
          addedAt: Date.now(),
          fileObj: file,
          receivedFrom: transfer.peerName || 'Nearby device',
          checksum: transfer.checksum
        };
        setFiles((prev) => [item, ...prev]);
        persistNewFiles([item]);
      }
    });
    rtc.setLocalName(localDevice.name);
    void storageService.clearStaleChunks(24 * 60 * 60 * 1000).catch(() => {});

    rtcManagerRef.current = rtc;

    const unsubAuth = authService.subscribe((newUser, guest) => {
      setCurrentUser(newUser);
      setIsGuest(guest);
      if (newUser) {
        localDevice.user = newUser;
        localDevice.name = `${newUser.name} (${localDevice.os})`;
        rtc.setLocalName(localDevice.name);
        if (signalingService.isConnected()) signalingService.updateDevice(localDevice);
      }
    });

    if (currentUser) {
      localDevice.user = currentUser;
      localDevice.name = `${currentUser.name} (${localDevice.os})`;
      rtc.setLocalName(localDevice.name);
    }

    if (initialPairing?.signal) {
      const current = signalingService.getServerHost();
      if (current.host !== initialPairing.signal.host || current.port !== initialPairing.signal.port) {
        signalingService.setServerHost(initialPairing.signal.host, initialPairing.signal.port);
      }
    }
    signalingService.connect(localDevice);

    let wasConnected = false;
    const unsubStatus = signalingService.on('connection-status', (status: ConnectionStatus) => {
      setIsSignalingConnected(status.connected);
      if (status.replaced) {
        addToast('info', 'Opened in another tab', 'This device is now active in another tab. Reload here to use this tab instead.');
      } else if (status.connected && wasConnected === false) {
        addToast('success', 'Connected', 'Nearby devices can now see this device.');
      } else if (!status.connected && wasConnected) {
        addToast('error', 'Connection lost', 'Reconnecting to the local server…');
      }
      wasConnected = status.connected;
      if (!status.connected) setDevices([]);
    });

    const applyPeers = (data: any) => {
      setDevices((data.peers || []).filter((p: Device) => p.id !== localDevice.id));
    };
    const unsubPeers = signalingService.on('peer-list', applyPeers);
    const unsubRegistered = signalingService.on('registered', applyPeers);

    signalingService.fetchPeers(localDevice.id).then((peers) => {
      if (peers && peers.length > 0) {
        setDevices(peers);
      }
    });

    return () => {
      unsubAuth();
      unsubStatus();
      unsubPeers();
      unsubRegistered();
      rtc.destroy();
      rtcManagerRef.current = null;
      signalingService.disconnect();
    };
  }, [localDevice]);

  // Handle Full Window Drag & Drop
  const handleWindowDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsWindowDragging(true);
  };

  const handleWindowDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    if (e.relatedTarget === null) {
      setIsWindowDragging(false);
    }
  };

  const handleWindowDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsWindowDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      setDroppedFiles(Array.from(e.dataTransfer.files));
      setIsUploadModalOpen(true);
    }
  };

  const handleRefreshDevices = async () => {
    setIsScanning(true);
    const peers = await signalingService.fetchPeers(localDevice.id);
    setDevices(peers);
    setTimeout(() => {
      setIsScanning(false);
      addToast('info', 'Discovery Scan Complete', `Found ${peers.length} active device(s) on subnet.`);
    }, 800);
  };

  const handleToggleSelectDevice = (deviceId: string) => {
    setSelectedDeviceIds((prev) =>
      prev.includes(deviceId) ? prev.filter((id) => id !== deviceId) : [...prev, deviceId]
    );
  };

  const handleSelectAllDevices = () => {
    if (selectedDeviceIds.length === devices.length) {
      setSelectedDeviceIds([]);
    } else {
      setSelectedDeviceIds(devices.map((d) => d.id));
    }
  };

  const handleSendToDevice = (device: Device) => {
    setSelectedDeviceIds([device.id]);
    setIsUploadModalOpen(true);
  };

  // Google Drive Share Action
  const handleOpenShare = (file: SharedFileItem) => {
    setShareFileTarget(file);
  };

  const handleOpenQRModal = (file?: SharedFileItem | null) => {
    setQrFileTarget(file || null);
    setIsQRModalOpen(true);
  };

  const handleQRScanned = async (result: { rawUrl: string }) => {
    const pairing = parsePairingUrl(result.rawUrl);
    if (!pairing?.peerId) {
      addToast('error', 'Not a pairing code', 'That QR code was not made by this app.');
      return;
    }
    if (pairing.peerId === localDevice.id) {
      addToast('info', 'That is this device', 'Scan the code shown on the other device.');
      return;
    }
    if (pairing.signal) {
      const current = signalingService.getServerHost();
      if (current.host !== pairing.signal.host || current.port !== pairing.signal.port) {
        signalingService.setServerHost(pairing.signal.host, pairing.signal.port);
      }
    }
    setPendingPairPeer(pairing.peerId);
  };

  // Finish pairing once the scanned device shows up in the peer list.
  useEffect(() => {
    if (!pendingPairPeer) return;
    const peer = devices.find((d) => d.id === pendingPairPeer);
    if (peer) {
      setPendingPairPeer(null);
      setSelectedDeviceIds([peer.id]);
      setCurrentTab('computers');
      addToast('success', 'Paired', `Connected to ${peer.name}. Send it files, or wait for it to send to you.`);
      return;
    }
    const timer = setTimeout(() => {
      setPendingPairPeer(null);
      addToast('error', 'Device not found', 'The other device is not online. Make sure both are on the same Wi-Fi with the app open.');
    }, 15000);
    return () => clearTimeout(timer);
  }, [pendingPairPeer, devices]);

  // The address other devices should open: the LAN IP instead of "localhost".
  useEffect(() => {
    if (!isSignalingConnected || !LOCAL_HOSTNAMES.includes(window.location.hostname)) return;
    void signalingService.fetchServerInfo().then((info) => {
      const ip = info?.lanIps?.[0];
      if (ip) setLanBaseUrl(`${window.location.protocol}//${ip}${window.location.port ? `:${window.location.port}` : ''}`);
    });
  }, [isSignalingConnected]);

  const pairingUrl = (() => {
    const params = new URLSearchParams({ peer: localDevice.id });
    const server = signalingService.getServerHost();
    const pageHost = new URL(lanBaseUrl).hostname;
    if (server.host !== window.location.hostname && server.host !== pageHost) {
      params.set('signal', `${server.host}:${server.port}`);
    }
    return `${lanBaseUrl}/?${params.toString()}`;
  })();

  /** Encryption needs a passphrase and a secure page (WebCrypto is unavailable over plain-HTTP LAN IPs). */
  const ensureEncryptionReady = (encrypt: boolean): boolean => {
    if (!encrypt) return true;
    if (!isSecureCryptoAvailable()) {
      addToast('error', 'Encryption unavailable', 'Open the app over HTTPS or on localhost to encrypt, or turn encryption off.');
      return false;
    }
    if (!cryptoService.hasPassphrase()) {
      addToast('info', 'Set a passphrase first', 'Choose a passphrase and share it with the receiver.');
      setIsEncryptionModalOpen(true);
      return false;
    }
    return true;
  };

  const sendFiles = async (filesToSend: File[], peerIds: string[], encrypt: boolean, compress: boolean) => {
    const rtc = rtcManagerRef.current;
    if (!rtc || peerIds.length === 0 || !ensureEncryptionReady(encrypt)) return false;

    for (const original of filesToSend) {
      let payload = original;
      let compression;
      if (compress) {
        try {
          const result = await gzipFile(original);
          if (result) {
            payload = result.file;
            compression = result.compression;
          }
        } catch (e) {
          console.warn('[Compression] Skipped:', e);
        }
      }
      try {
        await rtc.sendFile(payload, peerIds, { encrypt, compression });
      } catch (err: any) {
        addToast('error', 'Could not start transfer', `"${original.name}": ${err?.message || err}`);
        return false;
      }
    }
    return true;
  };

  const handleSendToPeersFromShareModal = async (file: SharedFileItem, peerIds: string[], encrypted: boolean) => {
    if (!file.fileObj) {
      addToast('error', 'Nothing to send', `"${file.name}" has no stored content on this device.`);
      return;
    }
    if (await sendFiles([file.fileObj], peerIds, encrypted, false)) {
      addToast('success', 'Transfer started', `Sending "${file.name}" to ${peerIds.length} device(s).`);
    }
  };

  const handleStartTransfer = async (stagedFiles: File[], targetPeerIds: string[], useCompression: boolean) => {
    const started = await sendFiles(stagedFiles, targetPeerIds, isEncrypted, useCompression);
    if (!started) return;

    const now = Date.now();
    const items: SharedFileItem[] = stagedFiles.map((file, i) => ({
      id: `f-${now}-${i}`,
      name: file.name,
      size: file.size,
      type: file.type,
      extension: extensionOf(file.name),
      addedAt: now,
      fileObj: file
    }));
    setFiles((prev) => [...items, ...prev]);
    persistNewFiles(items);
    addToast('success', 'Transfer started', `${stagedFiles.length} file(s) to ${targetPeerIds.length} device(s).`);
  };

  const handleToggleStar = (fileId: string) => {
    const target = files.find((f) => f.id === fileId);
    if (!target) return;
    patchFile(fileId, { isStarred: !target.isStarred });
    addToast('info', target.isStarred ? 'Removed from Starred' : 'Added to Starred', `"${target.name}"`);
  };

  const handleDeleteFile = (fileId: string) => {
    patchFile(fileId, { isDeleted: true });
    if (selectedFile?.id === fileId) {
      setSelectedFile(null);
      setIsInfoPanelOpen(false);
    }
    addToast('info', 'Moved to Trash', 'You can restore it from Trash.');
  };

  const handleRestoreFile = (fileId: string) => {
    patchFile(fileId, { isDeleted: false });
    addToast('success', 'Restored', 'The file is back in My Drive.');
  };

  const handlePermanentDelete = (fileId: string) => {
    setFiles((prev) => prev.filter((f) => f.id !== fileId));
    if (selectedFile?.id === fileId) setSelectedFile(null);
    void storageService.deleteLibraryItem(fileId).catch((err) => console.warn('[Library] Delete failed:', err));
    addToast('info', 'Deleted permanently', 'The file was removed from this device.');
  };

  const handleDownloadFile = (file: SharedFileItem) => {
    if (!file.fileObj) return;
    const url = URL.createObjectURL(file.fileObj);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };

  const handleChecksumComputed = (fileId: string, checksum: string) => patchFile(fileId, { checksum });

  const handlePauseTransfer = (id: string) => rtcManagerRef.current?.pauseTransfer(id);
  const handleResumeTransfer = (id: string) => void rtcManagerRef.current?.resumeTransfer(id);
  const handleCancelTransfer = (id: string) => rtcManagerRef.current?.cancelTransfer(id);
  const handleAcceptTransfer = async (id: string, passphrase?: string) => {
    await rtcManagerRef.current?.acceptTransfer(id, passphrase);
  };
  const handleDeclineTransfer = (id: string) => rtcManagerRef.current?.declineTransfer(id);
  const incomingTransfers = transfers.filter((t) => t.status === 'incoming');

  const handleDownloadTransfer = (transfer: Transfer) => {
    if (transfer.blobUrl) {
      const a = document.createElement('a');
      a.href = transfer.blobUrl;
      a.download = transfer.fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      addToast('success', 'Download Complete', `Saved "${transfer.fileName}" locally.`);
    }
  };

  return (
    <div 
      onDragOver={handleWindowDragOver}
      onDragLeave={handleWindowDragLeave}
      onDrop={handleWindowDrop}
      className="flex h-screen overflow-hidden bg-[#f8fafc] relative font-['Plus_Jakarta_Sans',sans-serif] w-screen max-w-full"
    >
      {/* Toast Notifications */}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />

      {/* Google Drive Drag Overlay */}
      {isWindowDragging && (
        <div className="absolute inset-0 z-50 bg-blue-600/10 backdrop-blur-xs border-4 border-dashed border-blue-500 m-4 rounded-3xl flex flex-col items-center justify-center pointer-events-none animate-in fade-in duration-150">
          <div className="w-20 h-20 rounded-3xl bg-blue-600 text-white flex items-center justify-center shadow-2xl mb-4">
            <UploadCloud className="w-10 h-10 animate-bounce" />
          </div>
          <h2 className="text-2xl font-black text-slate-800">Drop files to instantly share via Offline P2P</h2>
          <p className="text-sm text-slate-500 mt-1">Files will be cached in IndexedDB and ready to stream to nearby devices</p>
        </div>
      )}

      {/* Google Drive Responsive Sidebar Drawer (Item 3, 17, 20) */}
      <Sidebar
        currentTab={currentTab}
        setCurrentTab={setCurrentTab}
        openUploadModal={() => setIsUploadModalOpen(true)}
        openEncryptionModal={() => setIsEncryptionModalOpen(true)}
        openQRModal={() => handleOpenQRModal(null)}
        openQRScanner={() => setIsQRScannerOpen(true)}
        openHelpModal={() => setIsHelpModalOpen(true)}
        discoveredCount={devices.length}
        activeTransfersCount={transfers.filter((t) => t.status === 'transferring').length}
        isEncrypted={isEncrypted}
        totalTransferredBytes={totalTransferredBytes}
        storageUsage={storageUsage}
        isMobileOpen={isMobileMenuOpen}
        onCloseMobile={() => setIsMobileMenuOpen(false)}
      />

      {/* Main Drive Workspace */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden min-w-0">
        {/* Google Drive Header (Item 3, 11, 16) */}
        <Header
          localDevice={localDevice}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          isSignalingConnected={isSignalingConnected}
          isEncrypted={isEncrypted}
          openEncryptionModal={() => setIsEncryptionModalOpen(true)}
          openDirectConnectModal={() => setIsDirectConnectOpen(true)}
          openUploadModal={() => setIsUploadModalOpen(true)}
          openQRModal={() => handleOpenQRModal(null)}
          openQRScanner={() => setIsQRScannerOpen(true)}
          openHelpModal={() => setIsHelpModalOpen(true)}
          onOpenMobileMenu={() => setIsMobileMenuOpen(true)}
          toggleInfoPanel={() => setIsInfoPanelOpen(!isInfoPanelOpen)}
          isInfoPanelOpen={isInfoPanelOpen}
          user={currentUser}
          isGuest={isGuest}
          onLogout={() => {
            authService.logout();
            setIsAuthModalOpen(true);
          }}
          onOpenAuth={() => setIsAuthModalOpen(true)}
          activeFilter={activeFilter}
          setActiveFilter={setActiveFilter}
        />

        {/* Content & Details Split View */}
        <div className="flex-1 flex overflow-hidden min-w-0">
          <main className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8 min-w-0">
            <div className="max-w-7xl mx-auto w-full">
              {currentTab === 'computers' && (
                <DeviceRadar
                  devices={devices}
                  selectedDeviceIds={selectedDeviceIds}
                  onToggleSelectDevice={handleToggleSelectDevice}
                  onSelectAllDevices={handleSelectAllDevices}
                  onSendToDevice={handleSendToDevice}
                  onRefreshDevices={handleRefreshDevices}
                  isScanning={isScanning}
                />
              )}

              {currentTab === 'transfers' && (
                <TransferManager
                  transfers={transfers}
                  onPause={handlePauseTransfer}
                  onResume={handleResumeTransfer}
                  onCancel={handleCancelTransfer}
                  onDownload={handleDownloadTransfer}
                />
              )}

              {currentTab !== 'computers' && currentTab !== 'transfers' && (
                <FileGrid
                  files={files}
                  currentTab={currentTab}
                  onSelectFile={(f) => {
                    setSelectedFile(f);
                    setIsInfoPanelOpen(true);
                  }}
                  selectedFile={selectedFile}
                  onShareFile={handleOpenShare}
                  onDeleteFile={handleDeleteFile}
                  onRestoreFile={handleRestoreFile}
                  onPermanentDelete={handlePermanentDelete}
                  onDownloadFile={handleDownloadFile}
                  onToggleStar={handleToggleStar}
                  onNavigateHome={() => setCurrentTab('my-drive')}
                  searchQuery={searchQuery}
                  activeTypeFilter={activeFilter}
                  setActiveTypeFilter={setActiveFilter}
                />
              )}
            </div>
          </main>

          {/* Google Drive Right Details / Activity Inspector */}
          {isInfoPanelOpen && selectedFile && (
            <FileDetailsPanel
              isOpen={isInfoPanelOpen}
              onClose={() => setIsInfoPanelOpen(false)}
              file={selectedFile}
              onShare={handleOpenShare}
              onDelete={handleDeleteFile}
              onDownload={handleDownloadFile}
              onToggleStar={handleToggleStar}
              isStarred={selectedFile.isStarred}
              onChecksumComputed={handleChecksumComputed}
            />
          )}
        </div>
      </div>

      {/* Floating Transfer Widget */}
      <TransferWidget
        transfers={transfers}
        onPause={handlePauseTransfer}
        onResume={handleResumeTransfer}
        onCancel={handleCancelTransfer}
        onDownload={handleDownloadTransfer}
      />

      {/* Modals */}
      <ShareModal
        isOpen={!!shareFileTarget}
        onClose={() => setShareFileTarget(null)}
        file={shareFileTarget}
        devices={devices}
        onSendToPeers={handleSendToPeersFromShareModal}
        onOpenQR={(file) => handleOpenQRModal(file)}
        isEncrypted={isEncrypted}
      />

      <QRCodeModal
        isOpen={isQRModalOpen}
        onClose={() => setIsQRModalOpen(false)}
        localDevice={localDevice}
        file={qrFileTarget}
        isEncrypted={isEncrypted}
        pairingUrl={pairingUrl}
      />

      <QRScannerModal
        isOpen={isQRScannerOpen}
        onClose={() => setIsQRScannerOpen(false)}
        onScanned={handleQRScanned}
      />

      <FileDropzoneModal
        isOpen={isUploadModalOpen}
        initialFiles={droppedFiles}
        onClose={() => {
          setIsUploadModalOpen(false);
          setDroppedFiles([]);
        }}
        devices={devices}
        selectedDeviceIds={selectedDeviceIds}
        activeTransfers={transfers}
        onStartTransfer={handleStartTransfer}
        isEncrypted={isEncrypted}
      />

      <EncryptionModal
        isOpen={isEncryptionModalOpen}
        onClose={() => setIsEncryptionModalOpen(false)}
        isEncrypted={isEncrypted}
        setIsEncrypted={setIsEncrypted}
      />

      <DirectConnectModal
        isOpen={isDirectConnectOpen}
        onClose={() => setIsDirectConnectOpen(false)}
        shareUrl={lanBaseUrl}
      />

      <AuthModal
        isOpen={isAuthModalOpen}
        canDismiss={currentUser !== null}
        onSuccess={(user) => {
          setCurrentUser(user);
          setIsAuthModalOpen(false);
          addToast('success', 'Welcome!', `Signed in as ${user.name}`);
        }}
        onClose={() => setIsAuthModalOpen(false)}
      />

      <IncomingTransferModal
        transfer={incomingTransfers[incomingTransfers.length - 1] ?? null}
        queuedCount={Math.max(0, incomingTransfers.length - 1)}
        onAccept={handleAcceptTransfer}
        onDecline={handleDeclineTransfer}
      />

      {/* Help & Support / Documentation / Privacy / Terms Modal */}
      <HelpSupportModal
        isOpen={isHelpModalOpen}
        onClose={() => setIsHelpModalOpen(false)}
      />
    </div>
  );
};

export default App;
