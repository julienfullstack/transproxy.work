import { useEffect, useRef } from 'react'

// Called only by an explicit download action. Revoke every live URL when the
// unlocked screen unmounts (lock, sign-out, account switch or navigation).
export function useDownloads() {
  const urls = useRef(new Set<string>())
  useEffect(() => () => { for (const url of urls.current) URL.revokeObjectURL(url); urls.current.clear() }, [])
  return (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob)
    urls.current.add(url)
    const link = document.createElement('a')
    link.href = url; link.download = filename
    document.body.append(link); link.click(); link.remove()
    setTimeout(() => { URL.revokeObjectURL(url); urls.current.delete(url) }, 1000)
  }
}
