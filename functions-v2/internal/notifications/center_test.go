package notifications

import (
	"testing"

	"github.com/rundi/functions-v2/internal/fcm"
)

func TestChatNotificationsUseVibratingChatChannel(t *testing.T) {
	for _, notificationType := range []Type{ChatMessage, SupportChat} {
		entry, ok := catalog[notificationType]
		if !ok {
			t.Fatalf("notification type %q is missing from catalog", notificationType)
		}
		if entry.ChannelID != fcm.ChatChannel {
			t.Errorf("notification type %q uses channel %q, want %q", notificationType, entry.ChannelID, fcm.ChatChannel)
		}
	}
}
