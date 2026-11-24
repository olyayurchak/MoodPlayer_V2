import { useCallback, useEffect, useRef, useState } from "react"

export type CameraStreamStatus =
  | "idle"
  | "requesting"
  | "granted"
  | "denied"
  | "unavailable"
  | "error"

type UseCameraStreamResult = {
  stream: MediaStream | null
  status: CameraStreamStatus
  /** True until the browser request settles, even after logical invalidation. */
  requestPending: boolean
  /** Requests video on explicit allow/retry or on rescan after a prior grant.
   *  An existing stream or unsettled browser request blocks another request. */
  requestAccess: () => void
  /** Stops every track and drops the stream (camera indicator off). Status
   *  stays `"granted"` if access was granted, so the next `requestAccess`
   *  re-acquires quietly — no `"requesting"` state, no permission UI. */
  release: () => void
}

/**
 * Owns the camera `MediaStream`'s lifecycle for the Camera Permission →
 * Scanning flow. Initial access and retries after denial require an
 * explicit user action.
 *
 * Owned by `App.tsx`, which releases the stream whenever the Camera
 * Permission screen is left (scan finished, or back to Intro) and
 * re-acquires it when that screen is shown again after an earlier grant
 * ("Scan again"). The camera is therefore only live during the scan
 * itself. Release and unmount invalidate pending results and stop owned
 * tracks, but the browser request still has to settle.
 */
export function useCameraStream(): UseCameraStreamResult {
  const [stream, setStream] = useState<MediaStream | null>(null)
  const [status, setStatus] = useState<CameraStreamStatus>("idle")
  const [requestPending, setRequestPending] = useState(false)
  const pendingRequestRef = useRef<{ valid: boolean } | null>(null)
  const mountedRef = useRef(false)
  const streamRef = useRef<MediaStream | null>(null)
  /** Access was granted earlier this session (cleared again by a failure). */
  const grantedRef = useRef(false)

  const requestAccess = useCallback(() => {
    if (pendingRequestRef.current || streamRef.current) return

    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus("unavailable")
      return
    }

    const request = { valid: true }
    pendingRequestRef.current = request
    setRequestPending(true)
    if (!grantedRef.current) setStatus("requesting")

    const freeRequestSlot = () => {
      if (pendingRequestRef.current !== request) return
      pendingRequestRef.current = null
      if (mountedRef.current) setRequestPending(false)
    }

    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "user" }, audio: false })
      .then(
        (mediaStream) => {
          if (pendingRequestRef.current !== request || !request.valid) {
            mediaStream.getTracks().forEach((track) => track.stop())
            freeRequestSlot()
            return
          }

          streamRef.current = mediaStream
          grantedRef.current = true
          setStatus("granted")
          setStream(mediaStream)
          freeRequestSlot()
        },
        (error: unknown) => {
          if (pendingRequestRef.current !== request || !request.valid) {
            freeRequestSlot()
            return
          }

          grantedRef.current = false
          const name = error instanceof DOMException ? error.name : undefined
          if (name === "NotAllowedError" || name === "SecurityError") {
            setStatus("denied")
          } else if (name === "NotFoundError" || name === "OverconstrainedError") {
            setStatus("unavailable")
          } else {
            setStatus("error")
          }
          freeRequestSlot()
        },
      )
  }, [])

  const invalidateAndStop = useCallback(() => {
    // Keep an invalidated request in the slot until its browser prompt settles.
    if (pendingRequestRef.current) pendingRequestRef.current.valid = false
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
  }, [])

  const release = useCallback(() => {
    invalidateAndStop()
    setStream(null)
    setStatus((current) => (current === "requesting" ? "idle" : current))
  }, [invalidateAndStop])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      invalidateAndStop()
    }
  }, [invalidateAndStop])

  return { stream, status, requestPending, requestAccess, release }
}
