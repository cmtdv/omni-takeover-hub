import { ImageResponse } from 'next/og';

export const size = { width: 32, height: 32 };
export const contentType = 'image/png';

export default function Icon() {
  return new ImageResponse(
    <div style={{
      display: 'flex', width: '100%', height: '100%', borderRadius: 7, background: '#203d72',
      alignItems: 'center', justifyContent: 'center', color: '#e8f0ff', fontSize: 23, fontWeight: 750,
    }}>O</div>,
    size,
  );
}
