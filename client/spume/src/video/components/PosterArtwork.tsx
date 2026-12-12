import { createSignal, onCleanup, onMount, type Accessor, type JSX } from "solid-js";

export function posterZoom(imageRatio: number, frameRatio: number): number {
  const zoom = Math.max(imageRatio / frameRatio, frameRatio / imageRatio);
  return Math.min(zoom, 2);
}

export function PosterArtwork(props: {
  children: JSX.Element;
  caption?: Accessor<HTMLDivElement | undefined>;
}) {
  const [zoom, setZoom] = createSignal(1);
  const [captionHeight, setCaptionHeight] = createSignal(0);
  let container!: HTMLDivElement;

  onMount(() => {
    const caption = props.caption?.();
    const updateZoom = () => {
      const image = container.querySelector("img");
      const { width, height } = container.getBoundingClientRect();
      const textHeight = caption?.getBoundingClientRect().height ?? 0;
      setCaptionHeight(textHeight);
      const imageHeight = height - textHeight;
      if (image?.naturalWidth && image.naturalHeight && width && imageHeight > 0) {
        setZoom(posterZoom(image.naturalWidth / image.naturalHeight, width / imageHeight));
      }
    };
    const observer = new ResizeObserver(updateZoom);
    observer.observe(container);
    if (caption) observer.observe(caption);
    container.addEventListener("load", updateZoom, true);
    updateZoom();
    onCleanup(() => {
      observer.disconnect();
      container.removeEventListener("load", updateZoom, true);
    });
  });

  return (
    <div ref={container} class="absolute inset-0 overflow-hidden">
      <div
        class="absolute inset-0 overflow-hidden [&_img]:object-center [&_img]:origin-center [&_img]:[transform:scale(var(--poster-zoom))] [&_img]:transition-[scale] [&_img]:duration-300 [&_img]:ease-out [&_img]:scale-100 group-hover:[&_img]:scale-[var(--poster-hover-zoom)] motion-reduce:[&_img]:transition-none"
        style={{
          bottom: `${captionHeight()}px`,
          "--poster-zoom": zoom(),
          "--poster-hover-zoom": 1 / zoom(),
        }}
      >
        {props.children}
      </div>
    </div>
  );
}
