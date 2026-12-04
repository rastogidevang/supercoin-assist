chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type !== "gcx.playChime" || sender.tab) return;
  const audio = document.querySelector("audio");
  audio.currentTime = 0;
  audio.play().then(() => reply(true), () => reply(false));
  return true;
});
