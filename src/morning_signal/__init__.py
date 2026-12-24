"""Morning Signal — auto-generated daily briefing podcast.

Generates a podcast script via Claude with web search, converts it to audio
with a TTS engine (Amazon Polly or Google Chirp3 HD), and publishes the MP3 + RSS
feed to S3.
"""

__version__ = "0.5.0"

__all__ = ["__version__"]
