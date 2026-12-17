package config

import "testing"

func TestLoad_RequiresProjectAndInstance(t *testing.T) {
	t.Setenv("GCP_PROJECT_ID", "")
	t.Setenv("INSTANCE_CONNECTION_NAME", "")
	if _, err := Load(); err == nil {
		t.Fatal("esperaba error por vars requeridas ausentes")
	}
}

func TestLoad_Defaults(t *testing.T) {
	t.Setenv("GCP_PROJECT_ID", "test-proj")
	t.Setenv("INSTANCE_CONNECTION_NAME", "p:r:i")
	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.DBPoolMax != 5 {
		t.Errorf("DB_POOL_MAX default=%d want 5", cfg.DBPoolMax)
	}
	if cfg.DBStatementTimeout.Milliseconds() != 10000 {
		t.Errorf("timeout default=%v want 10s", cfg.DBStatementTimeout)
	}
	if cfg.AppCheckEnforce != "monitor" {
		t.Errorf("APP_CHECK_ENFORCE default=%q want monitor", cfg.AppCheckEnforce)
	}
	if cfg.Region != "us-central1" {
		t.Errorf("REGION default=%q want us-central1 (Firestore location)", cfg.Region)
	}
	if cfg.ConsumerWakeWindow.Seconds() != 15 || cfg.ConsumerWakeShortWindow != 0 {
		t.Errorf("wake windows = %v / %v", cfg.ConsumerWakeWindow, cfg.ConsumerWakeShortWindow)
	}
}

func TestLoadConsumerWakeWindows(t *testing.T) {
	t.Setenv("GCP_PROJECT_ID", "p")
	t.Setenv("INSTANCE_CONNECTION_NAME", "p:r:i")
	t.Setenv("CONSUMER_WAKE_WINDOW_SECONDS", "30")
	t.Setenv("CONSUMER_WAKE_SHORT_WINDOW_SECONDS", "3")
	cfg, err := Load()
	if err != nil || cfg.ConsumerWakeWindow.Seconds() != 30 || cfg.ConsumerWakeShortWindow.Seconds() != 3 {
		t.Fatalf("invalid config: %+v %v", cfg, err)
	}
	t.Setenv("CONSUMER_WAKE_WINDOW_SECONDS", "0")
	if _, err := Load(); err == nil {
		t.Fatal("zero long window must be rejected")
	}
}

func TestLoad_InvalidAppCheckMode(t *testing.T) {
	t.Setenv("GCP_PROJECT_ID", "p")
	t.Setenv("INSTANCE_CONNECTION_NAME", "p:r:i")
	t.Setenv("APP_CHECK_ENFORCE", "bogus")
	if _, err := Load(); err == nil {
		t.Fatal("esperaba error por APP_CHECK_ENFORCE inválido")
	}
}

func TestLoad_RateLimitSettings(t *testing.T) {
	t.Setenv("GCP_PROJECT_ID", "p")
	t.Setenv("INSTANCE_CONNECTION_NAME", "p:r:i")
	t.Setenv("RATE_LIMIT_MODE", "enforce")
	t.Setenv("RATE_LIMIT_PUBLIC_MODE", "monitor")
	t.Setenv("RATE_LIMIT_CHATS_PER_MINUTE", "25")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.RateLimitMode != "enforce" || cfg.RateLimitPublicMode != "monitor" || cfg.RateLimitLimits["chats"] != 25 {
		t.Fatalf("unexpected rate limit settings: %+v", cfg)
	}
	t.Setenv("RATE_LIMIT_CHATS_PER_MINUTE", "0")
	if _, err := Load(); err == nil {
		t.Fatal("expected invalid limit error")
	}
}
