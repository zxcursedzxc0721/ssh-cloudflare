// Package protocol — кадры протокола между Go-клиентами (agent/bridge)
// и релеем (Cloudflare Worker, relay/src/tunnel.ts).
//
// Текстовые кадры = JSON (служебные), бинарные кадры = данные SSH.
package protocol

import "encoding/json"

// Version — версия протокола (поле v во всех служебных кадрах).
const Version = 1

// Коды закрытия WebSocket (диапазон 4000–4999 зарезервирован под приложение).
const (
	CloseProtocolError = 4400
	CloseBadToken      = 4401
	CloseNotPaired     = 4402
	ClosePeerGone      = 4403
	CloseReplaced      = 4410
	// CloseRelayConfig — релей не настроен (нет AUTH_TOKEN).
	CloseRelayConfig = 1011
)

// CloseNormal — штатное закрытие сессии.
const CloseNormal = 1000

// Role — роль подключающегося к релею.
type Role string

const (
	RoleAgent  Role = "agent"
	RoleClient Role = "client"
)

// Hello — первый текстовый кадр после открытия WebSocket.
type Hello struct {
	V       int    `json:"v"`
	Role    Role   `json:"role"`
	Token   string `json:"token,omitempty"`
	Session string `json:"session,omitempty"`
}

// Control — служебные кадры от релея (и наши ping-запросы).
//
//	{"v":1,"ok":true}                        — hello принят
//	{"v":1,"ok":false,"error":"bad token"}    — hello отклонён
//	{"v":1,"event":"paired"}                 — оба конца в туннеле, сессия готова
//	{"v":1,"event":"peer_closed"}            — противоположный конец отключился
//	{"v":1,"pong":true}                      — ответ на {"v":1,"ping":true}
type Control struct {
	V     int    `json:"v"`
	OK    *bool  `json:"ok,omitempty"`
	Error string `json:"error,omitempty"`
	Event string `json:"event,omitempty"`
	Ping  bool   `json:"ping,omitempty"`
	Pong  bool   `json:"pong,omitempty"`
}

// ParseControl разбирает текстовый служебный кадр.
func ParseControl(data []byte) (Control, error) {
	var c Control
	err := json.Unmarshal(data, &c)
	return c, err
}

// IsEvent сообщает, является ли кадр событием с данным именем.
func (c Control) IsEvent(name string) bool {
	return c.Event == name
}
