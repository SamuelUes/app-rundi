// cmd/scheduler — Cloud Run Job invocado por Cloud Scheduler: presencia
// vencida, expiración de ofertas, reconciliación de proyecciones y sweeps
// (doc §2.1: "Cloud Scheduler dispara sweepers, presencia, batch y
// reconciliación").
package main

import (
	"context"
	"log/slog"
	"os"
	"strconv"
	"time"

	"cloud.google.com/go/firestore"
	firebase "firebase.google.com/go/v4"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/rundi/functions-v2/internal/calls"
	"github.com/rundi/functions-v2/internal/compliance"
	"github.com/rundi/functions-v2/internal/config"
	"github.com/rundi/functions-v2/internal/crew"
	"github.com/rundi/functions-v2/internal/db"
	"github.com/rundi/functions-v2/internal/fcm"
	"github.com/rundi/functions-v2/internal/fs"
	"github.com/rundi/functions-v2/internal/notifications"
	"github.com/rundi/functions-v2/internal/programmed"
	"github.com/rundi/functions-v2/internal/reconcile"
	"github.com/rundi/functions-v2/internal/tasks"
)

func main() {
	ctx := context.Background()
	cfg, err := config.Load()
	if err != nil {
		slog.Error("config", "err", err)
		os.Exit(1)
	}
	fsClient, err := fs.NewClient(ctx, cfg)
	if err != nil {
		slog.Error("firestore", "err", err)
		os.Exit(1)
	}
	defer fsClient.Close()
	pool, err := db.NewPool(ctx, cfg)
	if err != nil {
		slog.Error("postgres", "err", err)
		os.Exit(1)
	}
	defer pool.Close()

	crewSvc := crew.NewService(pool, fsClient)
	compSvc := compliance.NewService(pool, nil, nil, fsClient)
	progSvc := programmed.NewService(pool, fsClient)

	// SCHEDULER_ONLY selecciona el grupo de barridos (job dedicado por
	// cadencia; el job general sin la variable sigue corriéndolo TODO):
	//   programmed  — solo promoción de programados (gracia de 2min).
	//   realtime    — presencia, sesiones, ofertas, crew, llamadas y programados
	//                 (rundi-scheduler cada 5min).
	//   maintenance — reconcile, compliance diario, cleanups y retención
	//                 (rundi-maintenance cada 6h).
	only := os.Getenv("SCHEDULER_ONLY")
	var wakeConsumer func(context.Context) error
	if only == "" || only == "programmed" || only == "realtime" {
		producer, err := tasks.NewProducer(ctx, cfg)
		if err != nil {
			slog.Warn("programmed consumer wake unavailable", "err", err)
		} else {
			defer producer.Close()
			wakeConsumer = producer.WakeConsumer
		}
	}
	if only == "" || only == "programmed" || only == "realtime" {
		var sender *fcm.Sender
		if app, err := firebase.NewApp(ctx, nil); err == nil {
			sender, err = fcm.NewSender(ctx, app)
			if err != nil {
				slog.Warn("programmed notification push unavailable", "err", err)
			}
		} else {
			slog.Warn("programmed notification app unavailable", "err", err)
		}
		progSvc.SetNotifications(notifications.NewCenter(fsClient, sender))
	}
	if only == "programmed" {
		p, c, perr := processProgrammed(ctx, progSvc.Process, wakeConsumer, "scheduler-programmed")
		if perr != nil {
			slog.Error("programmed sweep", "err", perr)
			os.Exit(1)
		}
		slog.Info("programmed sweep", "promoted", p, "canceled", c)
		return
	}
	realtime := only == "" || only == "realtime"
	maintenance := only == "" || only == "maintenance"

	if realtime {
		if err := expirePresence(ctx, fsClient, pool, crewSvc, cfg.PresenceTimeout); err != nil {
			slog.Error("presence sweep", "err", err)
		}
		// Sesiones de disponibilidad vencidas (medianoche Nicaragua / fin de
		// servicio): revoca y proyecta offline solo si no está en viaje.
		if n, err := sweepExpiredDriverSessions(ctx, pool); err != nil {
			slog.Error("driver sessions sweep", "err", err)
		} else if n > 0 {
			slog.Info("driver sessions sweep", "revoked", n)
		}
		// Sesiones Firestore vencidas (autoridad _fs): revoca por la cola de
		// expiración con fence de secuencia; es no-op si no hay sesiones _fs.
		if n, err := compliance.SweepFirestoreSessionExpiry(ctx, fsClient); err != nil {
			slog.Error("Firestore availability expiry sweep", "err", err)
		} else if n > 0 {
			slog.Info("Firestore availability expiry sweep", "revoked", n)
		}
		if err := expireOffers(ctx, fsClient, pool); err != nil {
			slog.Error("offers sweep", "err", err)
		}
		// Invitaciones de crew vencidas (crew_invites + pendingInvite del
		// capitán): no hay TTL nativo — el chip del capitán se libera aquí.
		if n, err := crewSvc.SweepExpiredInvites(ctx); err != nil {
			slog.Error("crew invites sweep", "err", err)
		} else if n > 0 {
			slog.Info("crew invites sweep", "expired", n)
		}
		if err := expireStaleCalls(ctx, pool, fsClient); err != nil {
			slog.Error("calls sweep", "err", err)
		}
	}
	if maintenance {
		// Reconciliación: autoridad SQL → repara proyecciones atrasadas/ausentes.
		repaired, errs := reconcile.Run(ctx, pool, fsClient, reconcileWindow())
		slog.Info("reconcile done", "repaired", repaired, "errors", errs)
		// Cumplimiento diario: reevalúa conductores activos (complianceDaily v1).
		ev, cerr := compSvc.ScheduledSweep(ctx)
		slog.Info("compliance sweep", "evaluated", ev, "errors", cerr)
	}
	if realtime {
		// Viajes programados: promoción en ventana + retención
		// (processProgrammedRides de v1). Respaldo del job dedicado por minuto.
		runProgrammed(ctx, progSvc, wakeConsumer, "scheduler")
	}
	if maintenance {
		// Failed events require human review and are never purged here.
		if _, err := pool.Exec(ctx, `DELETE FROM public.outbox_events
			WHERE status = 'published' AND published_at < NOW() - interval '7 days'`); err != nil {
			slog.Warn("outbox purge", "err", err)
		}
		if _, err := pool.Exec(ctx, `DELETE FROM public.api_rate_limits WHERE ctid IN
			(SELECT ctid FROM public.api_rate_limits WHERE last_seen < NOW() - interval '1 hour' LIMIT 10000)`); err != nil {
			slog.Warn("rate limit cleanup", "err", err)
		}
		if n, err := progSvc.Cleanup(ctx); err == nil && n > 0 {
			slog.Info("programmed cleanup", "deleted", n)
		}
		// Limpieza de mensajes de chat (equivalente a cleanupChatMessages de v1).
		if err := cleanupChatMessages(ctx, fsClient); err != nil {
			slog.Error("chat cleanup", "err", err)
		}
		retentionSweep(ctx, fsClient)
	}
	slog.Info("scheduler done")
}

func reconcileWindow() time.Duration {
	minutes, err := strconv.ParseInt(os.Getenv("RECONCILE_WINDOW_MINUTES"), 10, 64)
	if err == nil && minutes > 0 && minutes <= int64((1<<63-1)/time.Minute) {
		return time.Duration(minutes) * time.Minute
	}
	return 7 * time.Hour
}

func processProgrammed(ctx context.Context, process func(context.Context, string) (int, int, error), wake func(context.Context) error, source string) (int, int, error) {
	p, c, err := process(ctx, source)
	// A failed promotion can still have committed outbox events before failing
	// to mark the Firestore document; wake on errors as well as successes.
	if wake != nil && (p > 0 || err != nil) {
		wakeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if wakeErr := wake(wakeCtx); wakeErr != nil {
			slog.Warn("programmed consumer wake failed; tick will recover", "err", wakeErr)
		}
	}
	return p, c, err
}

func runProgrammed(ctx context.Context, progSvc *programmed.Service, wake func(context.Context) error, source string) {
	p, c, err := processProgrammed(ctx, progSvc.Process, wake, source)
	if err != nil {
		slog.Error("programmed sweep", "err", err)
	}
	slog.Info("programmed sweep", "promoted", p, "canceled", c)
}

// expirePresence marca offline drivers_live con lastSeen más viejo que el
// umbral (reemplaza dependencia de onDisconnect) y aplica los efectos del
// trigger driverOffline de v1: rechaza ofertas pendientes del conductor y
// marca 'abandoned' a su seguidor de crew si lo tenía.
func expirePresence(ctx context.Context, c *firestore.Client, pool *pgxpool.Pool, crewSvc *crew.Service, timeout time.Duration) error {
	cutoff := time.Now().Add(-timeout)
	iter := c.Collection(fs.ColDriversLive).
		Where("status", "==", "online").
		Where("lastSeen", "<", cutoff).
		Documents(ctx)
	snaps, err := iter.GetAll()
	if err != nil {
		return err
	}
	expired := updateScannedDocuments(ctx, c, snaps, []firestore.Update{
		{Path: "status", Value: "offline"},
		{Path: "offlineAt", Value: firestore.ServerTimestamp},
	})
	for _, s := range expired {
		uid := s.Ref.ID
		// Cierra también la sesión SQL, cercada por la seq que el doc tenía al
		// escanearse: una reactivación posterior no debe desactivarse aquí.
		var expectedSeq int64
		hasSeq := false
		switch v := s.Data()["sessionSeq"].(type) {
		case int64:
			expectedSeq, hasSeq = v, true
		case float64:
			expectedSeq, hasSeq = int64(v), true
		}
		if err := revokeSessionForOffline(ctx, pool, uid, expectedSeq, hasSeq, "presence_expired"); err != nil {
			slog.Warn("presence session revoke", "uid", uid, "err", err)
		}
		// rejectDriverOffersOnOffline: ofertas pendientes → rejected.
		offers, err := c.Collection(fs.ColDriverOffers).
			Where("driverId", "==", uid).
			Where("status", "==", "pending").
			Documents(ctx).GetAll()
		if err == nil {
			updateScannedDocuments(ctx, c, offers, []firestore.Update{
				{Path: "status", Value: "rejected"},
				{Path: "reason", Value: "driver_offline"},
			})
		} else {
			slog.Warn("offline offers read", "uid", uid, "err", err)
		}
		// Espejo durable en ride_offers (auditoría).
		if _, err := pool.Exec(ctx, `
			UPDATE public.ride_offers
			SET status = 'rejected', responded_at = NOW()
			WHERE driver_id = $1 AND status = 'sent'`, uid); err != nil {
			slog.Warn("offers offline audit", "uid", uid, "err", err)
		}
		// markCrewFollowerAbandonedOnOffline (driverOffline.ts de v1).
		if err := crewSvc.MarkFollowerAbandoned(ctx, uid); err != nil {
			slog.Warn("crew abandon", "uid", uid, "err", err)
		}
	}
	slog.Info("presence sweep", "expired", len(expired))
	return nil
}

// expireStaleCalls — port de expireStaleCalls de v1: llamadas en estado
// ringing (initiated/ringing_*) cuyo acceptDeadline (o createdAt+60s) ya
// venció → 'missed' + archivo de sesión directo a SQL (backend-authoritative).
func expireStaleCalls(ctx context.Context, pool *pgxpool.Pool, c *firestore.Client) error {
	now := time.Now()
	expired := 0
	for _, status := range []string{"initiated", "ringing_client", "ringing_operator", "ringing_driver"} {
		snaps, err := c.Collection(fs.ColCalls).
			Where("status", "==", status).
			Limit(200).
			Documents(ctx).GetAll()
		if err != nil {
			return err
		}
		for _, s := range snaps {
			if !callExpired(s.Data(), now) {
				continue
			}
			missed, err := markCallMissedIfExpired(ctx, c, s.Ref, now)
			if err != nil {
				slog.Warn("call missed", "callId", s.Ref.ID, "err", err)
				continue
			}
			if !missed {
				continue
			}
			// Archiva directo (el webhook también puede archivar; ON CONFLICT).
			if err := calls.ArchiveCallSession(ctx, pool, c, s.Ref.ID); err != nil {
				slog.Warn("call archive", "callId", s.Ref.ID, "err", err)
			}
			expired++
		}
	}
	slog.Info("calls sweep", "missed", expired)
	return nil
}

// tsOrNil — epoch ms / timestamp → time.Time (señalización v1 usa ms).
func tsOrNil(v any) *time.Time {
	var ms float64
	switch n := v.(type) {
	case float64:
		ms = n
	case int64:
		ms = float64(n)
	case time.Time:
		return &n
	default:
		return nil
	}
	if ms <= 0 {
		return nil
	}
	t := time.UnixMilli(int64(ms))
	return &t
}

// expireOffers marca 'expired' las REALTIME_driver_offers vencidas y espeja
// el cierre en ride_offers (auditoría SQL). La expiración real de negocio la
// confirma el comando SQL (OFFER_TTL_SECONDS).
func expireOffers(ctx context.Context, c *firestore.Client, pool *pgxpool.Pool) error {
	iter := c.Collection(fs.ColDriverOffers).
		Where("status", "==", "pending").
		Where("expiresAt", "<", time.Now()).
		Documents(ctx)
	snaps, err := iter.GetAll()
	if err != nil {
		return err
	}
	expired := updateScannedDocuments(ctx, c, snaps, []firestore.Update{
		{Path: "status", Value: "expired"},
	})
	if _, err := pool.Exec(ctx, `
		UPDATE public.ride_offers
		SET status = 'expired', responded_at = NOW()
		WHERE status = 'sent' AND expires_at IS NOT NULL AND expires_at < NOW()`); err != nil {
		return err
	}
	slog.Info("offers sweep", "expired", len(expired))
	return nil
}

// cleanupChatMessages — borra mensajes de REALTIME_chats/{id}/messages con
// sentAt más viejo que la retención (efímeros; histórico vía chat_log_url
// cuando el flujo de soporte lo genere). Límite por seguridad.
func cleanupChatMessages(ctx context.Context, c *firestore.Client) error {
	cutoff := time.Now().Add(-7 * 24 * time.Hour)
	chats, err := c.Collection(fs.ColChats).Documents(ctx).GetAll()
	if err != nil {
		return err
	}
	deleted := 0
	for _, ch := range chats {
		iter := ch.Ref.Collection("messages").
			Where("sentAt", "<", cutoff).
			Limit(500).
			Documents(ctx)
		msgs, err := iter.GetAll()
		if err != nil {
			slog.Warn("chat cleanup query", "chat", ch.Ref.ID, "err", err)
			continue
		}
		batch := c.BulkWriter(ctx)
		for _, m := range msgs {
			if _, err := batch.Delete(m.Ref); err != nil {
				slog.Warn("chat cleanup delete", "err", err)
			}
		}
		batch.End()
		deleted += len(msgs)
	}
	slog.Info("chat cleanup", "deleted", deleted)
	return nil
}

// retentionSweep — retenciones de colecciones efímeras (los históricos viven
// en SQL): notification items 30d, trips_live terminal 7d, chats 30d,
// presence 7d. Equivalente a cleanupNotifications/cleanupOldRides(archivo)/
// cleanupOldChats/cleanupPresenceHistory de v1.
func retentionSweep(ctx context.Context, c *firestore.Client) {
	// Notificaciones leídas/nuevas >30d (collection group 'items').
	cut30 := time.Now().Add(-30 * 24 * time.Hour)
	if items, err := c.CollectionGroup("items").
		Where("createdAt", "<", cut30).Limit(2000).Documents(ctx).GetAll(); err == nil {
		b := c.BulkWriter(ctx)
		for _, d := range items {
			_, _ = b.Delete(d.Ref)
		}
		b.End()
		slog.Info("retention: notifications", "deleted", len(items))
	}
	// trips_live terminal >7d — borra doc + subcolección locations.
	cut7 := time.Now().Add(-7 * 24 * time.Hour)
	for _, status := range []string{"completed", "canceled", "rating_completed", "rating_skipped"} {
		trips, err := c.Collection(fs.ColTripsLive).
			Where("status", "==", status).
			Where("requestedAt", "<", cut7).Limit(500).Documents(ctx).GetAll()
		if err != nil {
			continue
		}
		for _, t := range trips {
			if locs, err := t.Ref.Collection("locations").Limit(500).Documents(ctx).GetAll(); err == nil {
				b := c.BulkWriter(ctx)
				for _, l := range locs {
					_, _ = b.Delete(l.Ref)
				}
				b.End()
			}
			_, _ = t.Ref.Delete(ctx)
		}
		if len(trips) > 0 {
			slog.Info("retention: trips_live", "status", status, "deleted", len(trips))
		}
	}
	// Chat docs >30d (los mensajes ya los limpia cleanupChatMessages).
	if chats, err := c.Collection(fs.ColChats).
		Where("createdAt", "<", cut30).Limit(500).Documents(ctx).GetAll(); err == nil {
		for _, ch := range chats {
			_, _ = ch.Ref.Delete(ctx)
		}
		if len(chats) > 0 {
			slog.Info("retention: chats", "deleted", len(chats))
		}
	}
	// presence >7d sin heartbeat.
	if pres, err := c.Collection(fs.ColPresence).
		Where("lastSeen", "<", cut7).Limit(1000).Documents(ctx).GetAll(); err == nil {
		b := c.BulkWriter(ctx)
		for _, p := range pres {
			_, _ = b.Delete(p.Ref)
		}
		b.End()
		if len(pres) > 0 {
			slog.Info("retention: presence", "deleted", len(pres))
		}
	}
	// Solo pagos terminales antiguos cuya proyección de viaje no exista.
	if pays, err := c.Collection(fs.ColPaymentsLive).Limit(1000).Documents(ctx).GetAll(); err == nil {
		for _, p := range pays {
			if !orphanPaymentEligible(p.Data(), p.UpdateTime, cut7) {
				continue
			}
			removed, err := removeOrphanPayment(ctx, c, p.Ref, cut7)
			if err != nil {
				slog.Warn("retention: orphan payment", "id", p.Ref.ID, "err", err)
			} else if removed {
				slog.Info("retention: orphan payment_live", "id", p.Ref.ID)
			}
		}
	}
}

func isMissingTrip(err error) bool {
	return status.Code(err) == codes.NotFound
}
