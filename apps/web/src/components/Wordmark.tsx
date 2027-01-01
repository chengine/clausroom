interface WordmarkProps {
  size?: 'sm' | 'lg';
}

/** `lg` leaves the crab out: the sign-in card has Claus standing on top of it. */
export function Wordmark({ size = 'sm' }: WordmarkProps) {
  return (
    <span className={`wordmark wordmark--${size}`}>
      {size === 'sm' && <img src="/claus.png" width={30} height={30} alt="" />}
      clausroom
    </span>
  );
}
