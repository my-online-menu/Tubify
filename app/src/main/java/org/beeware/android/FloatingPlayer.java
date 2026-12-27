package org.beeware.android;

import android.animation.ValueAnimator;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Outline;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Point;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewOutlineProvider;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.OvershootInterpolator;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import com.selvi.ytmp3.ytmp3.R;
import org.json.JSONObject;

/**
 * A bubble over other apps while music plays. Tapping it unfolds a small player;
 * dragging it moves it, and dropping it on the ✕ hides it until Tubify is opened again.
 */
class FloatingPlayer {

    private static final String PREFS = "floating_player";
    /** Set by MainActivity; the bubble only makes sense while Tubify is not on screen. */
    static volatile boolean appVisible = true;

    private final MusicService service;
    private final WindowManager windows;
    private final SharedPreferences prefs;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final float density;

    private Bubble bubble;
    private WindowManager.LayoutParams bubbleParams;
    private LinearLayout card;
    private TextView cardTitle;
    private ImageView cardArt, cardPlay;
    private View cardProgress;
    private ImageView trash;
    private ValueAnimator snap;
    private boolean dismissed = false;

    private String title = "";
    private Bitmap art;
    private boolean playing = false;

    private int surface, border, text, dim, accent, onAccent;

    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (bubble != null) bubble.invalidate();
            if (cardProgress != null) cardProgress.invalidate();
            if (bubble != null || card != null) main.postDelayed(this, 500);
        }
    };

    FloatingPlayer(MusicService service) {
        this.service = service;
        windows = (WindowManager) service.getSystemService(Context.WINDOW_SERVICE);
        prefs = service.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        density = service.getResources().getDisplayMetrics().density;
        loadTheme();
    }

    // ---------------- settings ----------------

    static boolean isWanted(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("enabled", false);
    }

    static void setWanted(Context c, boolean on) {
        c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean("enabled", on).apply();
    }

    static void saveTheme(Context c, String json) {
        c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("theme", json).apply();
    }

    private void loadTheme() {
        JSONObject theme;
        try {
            theme = new JSONObject(prefs.getString("theme", "{}"));
        } catch (Exception e) {
            theme = new JSONObject();
        }
        surface = color(theme, "surface", 0xff1f1f2b);
        border = color(theme, "border", 0xff2c2c3a);
        text = color(theme, "text", 0xfff3f3f6);
        dim = color(theme, "dim", 0xffa6a6b5);
        accent = color(theme, "accent", 0xff1db954);
        onAccent = color(theme, "onAccent", 0xff04130a);
    }

    static int color(JSONObject theme, String key, int fallback) {
        try {
            return Color.parseColor(theme.getString(key));
        } catch (Exception e) {
            return fallback;
        }
    }

    // ---------------- state ----------------

    void update(String newTitle, Bitmap newArt, boolean nowPlaying) {
        main.post(() -> {
            title = newTitle;
            art = newArt;
            playing = nowPlaying;
            refresh();
        });
    }

    /** Something that decides whether the bubble shows has changed. */
    void refresh() {
        main.post(() -> {
            if (appVisible) dismissed = false;
            if (appVisible || dismissed || !isWanted(service) || !Settings.canDrawOverlays(service)) {
                hide();
            } else if (bubble == null && card == null) {
                if (playing) showBubble();
            } else {
                if (bubble != null) bubble.setArt(art);
                fillCard();
            }
        });
    }

    void hide() {
        main.removeCallbacks(tick);
        if (snap != null) snap.cancel();
        bubble = (Bubble) remove(bubble);
        card = (LinearLayout) remove(card);
        cardProgress = null;
        trash = (ImageView) remove(trash);
    }

    private View remove(View v) {
        if (v != null) {
            try {
                windows.removeViewImmediate(v);
            } catch (Exception ignored) {
                // already gone
            }
        }
        return null;
    }

    private boolean add(View v, WindowManager.LayoutParams p) {
        try {
            windows.addView(v, p);
            return true;
        } catch (Exception e) {     // permission taken away in the meantime
            e.printStackTrace();
            return false;
        }
    }

    // ---------------- bubble ----------------

    private void showBubble() {
        loadTheme();
        int size = dp(66);
        Point screen = screen();
        bubbleParams = params(size, size, 0);
        bubbleParams.x = prefs.getBoolean("left", false) ? edge(true, size, screen) : edge(false, size, screen);
        bubbleParams.y = clampY((int) (prefs.getFloat("y", 0.3f) * screen.y), size, screen);

        Bubble view = new Bubble(service);
        view.setArt(art);
        view.setContentDescription("Tubify player");
        view.setOnTouchListener(new Drag());
        view.setOnClickListener(v -> expand());
        if (!add(view, bubbleParams)) return;
        bubble = view;
        view.setScaleX(0.3f);
        view.setScaleY(0.3f);
        view.setAlpha(0f);
        view.animate().scaleX(1f).scaleY(1f).alpha(1f).setDuration(260).setInterpolator(new OvershootInterpolator(1.4f));
        main.removeCallbacks(tick);
        main.post(tick);
    }

    private class Drag implements View.OnTouchListener {
        private final int slop = ViewConfiguration.get(service).getScaledTouchSlop();
        private float downX, downY;
        private int startX, startY;
        private boolean dragging;

        @Override
        public boolean onTouch(View v, MotionEvent e) {
            if (bubble == null) return false;
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    if (snap != null) snap.cancel();
                    downX = e.getRawX();
                    downY = e.getRawY();
                    startX = bubbleParams.x;
                    startY = bubbleParams.y;
                    dragging = false;
                    v.animate().scaleX(0.92f).scaleY(0.92f).setDuration(120);
                    return true;
                case MotionEvent.ACTION_MOVE:
                    float dx = e.getRawX() - downX, dy = e.getRawY() - downY;
                    if (!dragging && Math.hypot(dx, dy) > slop) {
                        dragging = true;
                        showTrash();
                    }
                    if (dragging) {
                        bubbleParams.x = startX + (int) dx;
                        bubbleParams.y = startY + (int) dy;
                        windows.updateViewLayout(v, bubbleParams);
                        if (trash != null) {
                            float s = overTrash() ? 1.25f : 1f;
                            trash.setScaleX(s);
                            trash.setScaleY(s);
                        }
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    v.animate().scaleX(1f).scaleY(1f).setDuration(120);
                    boolean drop = dragging && overTrash();
                    trash = (ImageView) remove(trash);
                    if (drop) {
                        dismissed = true;
                        hide();
                    } else if (dragging) {
                        snapToEdge();
                    } else if (e.getActionMasked() == MotionEvent.ACTION_UP) {
                        v.performClick();
                    }
                    return true;
            }
            return false;
        }
    }

    private void snapToEdge() {
        Point screen = screen();
        int size = bubbleParams.width;
        boolean left = bubbleParams.x + size / 2 < screen.x / 2;
        int fromX = bubbleParams.x, toX = edge(left, size, screen);
        bubbleParams.y = clampY(bubbleParams.y, size, screen);
        prefs.edit().putBoolean("left", left).putFloat("y", bubbleParams.y / (float) screen.y).apply();
        snap = ValueAnimator.ofInt(fromX, toX);
        snap.setDuration(240);
        snap.setInterpolator(new DecelerateInterpolator());
        snap.addUpdateListener(a -> {
            if (bubble == null) return;
            bubbleParams.x = (int) a.getAnimatedValue();
            windows.updateViewLayout(bubble, bubbleParams);
        });
        snap.start();
    }

    private void showTrash() {
        Point screen = screen();
        int size = dp(60), room = dp(80);    // room to grow when the bubble is over it
        ImageView view = new ImageView(service);
        view.setImageResource(R.drawable.fp_close);
        view.setBackground(shape(0xd9e23a4f, 0, size));
        int pad = dp(18), inset = (room - size) / 2;
        view.setPadding(pad, pad, pad, pad);
        WindowManager.LayoutParams p = params(size, size, WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE);
        p.x = (screen.x - size) / 2;
        p.y = screen.y - size - dp(90) + inset;
        if (add(view, p)) trash = view;
    }

    private boolean overTrash() {
        if (trash == null) return false;
        WindowManager.LayoutParams t = (WindowManager.LayoutParams) trash.getLayoutParams();
        double dx = (bubbleParams.x + bubbleParams.width / 2.0) - (t.x + t.width / 2.0);
        double dy = (bubbleParams.y + bubbleParams.height / 2.0) - (t.y + t.height / 2.0);
        return Math.hypot(dx, dy) < dp(64);
    }

    /** Rotation or a changed screen size: keep the bubble reachable. */
    void onScreenChanged() {
        main.post(() -> {
            if (card != null) collapse();
            else if (bubble != null) snapToEdge();
        });
    }

    // ---------------- unfolded player ----------------

    private void expand() {
        if (bubble == null) return;
        Point screen = screen();
        boolean left = bubbleParams.x + bubbleParams.width / 2 < screen.x / 2;
        int width = Math.min(screen.x - dp(24), dp(330));
        LinearLayout view = buildCard();
        view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.UNSPECIFIED);
        int height = view.getMeasuredHeight();

        WindowManager.LayoutParams p = params(width, WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH);
        p.x = left ? dp(12) : screen.x - width - dp(12);
        p.y = clampY(bubbleParams.y + bubbleParams.height / 2 - height / 2, height, screen);
        view.setOnTouchListener((v, e) -> {
            if (e.getActionMasked() == MotionEvent.ACTION_OUTSIDE) collapse();
            return false;
        });
        if (!add(view, p)) return;
        card = view;
        fillCard();
        bubble = (Bubble) remove(bubble);
        view.setPivotX(left ? 0 : width);
        view.setPivotY(height / 2f);
        view.setScaleX(0.25f);
        view.setScaleY(0.4f);
        view.setAlpha(0f);
        view.animate().scaleX(1f).scaleY(1f).alpha(1f).setDuration(220).setInterpolator(new DecelerateInterpolator());
    }

    private void collapse() {
        if (card == null) return;
        card = (LinearLayout) remove(card);
        cardProgress = null;
        showBubble();
    }

    private LinearLayout buildCard() {
        LinearLayout root = new LinearLayout(service);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(14), dp(12), dp(14), dp(12));
        root.setBackground(shape(surface, border, dp(22)));

        LinearLayout top = new LinearLayout(service);
        top.setGravity(Gravity.CENTER_VERTICAL);
        cardArt = new ImageView(service);
        cardArt.setScaleType(ImageView.ScaleType.CENTER_CROP);
        cardArt.setBackgroundColor(border);
        cardArt.setClipToOutline(true);
        cardArt.setOutlineProvider(new ViewOutlineProvider() {
            @Override public void getOutline(View v, Outline o) {
                o.setRoundRect(0, 0, v.getWidth(), v.getHeight(), dp(12));
            }
        });
        top.addView(cardArt, new LinearLayout.LayoutParams(dp(50), dp(50)));
        cardTitle = new TextView(service);
        cardTitle.setTextColor(text);
        cardTitle.setTextSize(15);
        cardTitle.setMaxLines(2);
        cardTitle.setEllipsize(TextUtils.TruncateAt.END);
        cardTitle.setTypeface(cardTitle.getTypeface(), android.graphics.Typeface.BOLD);
        LinearLayout.LayoutParams grow = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1);
        grow.setMargins(dp(12), 0, dp(4), 0);
        top.addView(cardTitle, grow);
        root.addView(top);

        cardProgress = new View(service) {
            private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            private final RectF bar = new RectF();
            @Override protected void onDraw(Canvas c) {
                float r = getHeight() / 2f;
                paint.setColor(border);
                bar.set(0, 0, getWidth(), getHeight());
                c.drawRoundRect(bar, r, r, paint);
                paint.setColor(accent);
                bar.set(0, 0, getWidth() * service.progress(), getHeight());
                c.drawRoundRect(bar, r, r, paint);
            }
        };
        LinearLayout.LayoutParams line = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(4));
        line.setMargins(0, dp(12), 0, dp(8));
        root.addView(cardProgress, line);

        LinearLayout row = new LinearLayout(service);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.addView(button(R.drawable.fp_open, "Open Tubify", dim, 44, v -> openApp()));
        row.addView(space());
        row.addView(button(R.drawable.fp_prev, "Previous", text, 48, v -> service.previousTrack()));
        cardPlay = button(R.drawable.fp_play, "Play or pause", onAccent, 52, v -> service.togglePlayback());
        cardPlay.setBackground(shape(accent, 0, dp(26)));
        LinearLayout.LayoutParams playSize = new LinearLayout.LayoutParams(dp(52), dp(52));
        playSize.setMargins(dp(8), 0, dp(8), 0);
        row.addView(cardPlay, playSize);
        row.addView(button(R.drawable.fp_next, "Next", text, 48, v -> service.nextTrack()));
        row.addView(space());
        row.addView(button(R.drawable.fp_close, "Fold", dim, 44, v -> collapse()));
        root.addView(row);
        return root;
    }

    private void fillCard() {
        if (card == null) return;
        cardTitle.setText(title);
        if (art != null) cardArt.setImageBitmap(art);
        else cardArt.setImageResource(R.drawable.fp_note);
        cardPlay.setImageResource(playing ? R.drawable.fp_pause : R.drawable.fp_play);
    }

    private ImageView button(int icon, String label, int tint, int size, View.OnClickListener action) {
        ImageView b = new ImageView(service);
        b.setImageResource(icon);
        b.setColorFilter(tint);
        b.setContentDescription(label);
        int pad = dp(size) / 4;
        b.setPadding(pad, pad, pad, pad);
        b.setLayoutParams(new LinearLayout.LayoutParams(dp(size), dp(size)));
        b.setOnClickListener(action);
        return b;
    }

    private View space() {
        View v = new View(service);
        v.setLayoutParams(new LinearLayout.LayoutParams(0, 1, 1));
        return v;
    }

    private void openApp() {
        Intent open = service.getPackageManager().getLaunchIntentForPackage(service.getPackageName());
        if (open == null) return;
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        service.startActivity(open);
    }

    // ---------------- helpers ----------------

    private WindowManager.LayoutParams params(int w, int h, int flags) {
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
        WindowManager.LayoutParams p = new WindowManager.LayoutParams(w, h, type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS | flags,
                PixelFormat.TRANSLUCENT);
        p.gravity = Gravity.TOP | Gravity.LEFT;
        return p;
    }

    private GradientDrawable shape(int fill, int stroke, float radius) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(radius);
        if (stroke != 0) d.setStroke(dp(1), stroke);
        return d;
    }

    private Point screen() {
        Point p = new Point();
        windows.getDefaultDisplay().getRealSize(p);
        return p;
    }

    private int edge(boolean left, int size, Point screen) {
        return left ? dp(6) : screen.x - size - dp(6);
    }

    private int clampY(int y, int height, Point screen) {
        return Math.max(dp(40), Math.min(y, screen.y - height - dp(70)));
    }

    private int dp(float v) { return Math.round(v * density); }

    /** Round cover with a progress ring; dimmed with a play sign while paused. */
    private class Bubble extends View {
        private final Paint cover = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        private final Paint ring = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF oval = new RectF();
        private Bitmap bitmap;

        Bubble(Context c) {
            super(c);
            ring.setStyle(Paint.Style.STROKE);
            ring.setStrokeCap(Paint.Cap.ROUND);
            ring.setStrokeWidth(dp(3.5f));
        }

        void setArt(Bitmap b) {
            if (b != bitmap) {
                bitmap = b;
                cover.setShader(b == null ? null : new BitmapShader(b, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP));
            }
            invalidate();
        }

        @Override
        protected void onDraw(Canvas c) {
            float mid = getWidth() / 2f, outer = mid - dp(3), inner = outer - dp(4);
            fill.setColor(surface);
            c.drawCircle(mid, mid, outer + dp(2), fill);
            if (bitmap != null) {
                float scale = 2 * inner / Math.min(bitmap.getWidth(), bitmap.getHeight());
                Matrix m = new Matrix();
                m.setScale(scale, scale);
                m.postTranslate(mid - bitmap.getWidth() * scale / 2, mid - bitmap.getHeight() * scale / 2);
                cover.getShader().setLocalMatrix(m);
                c.drawCircle(mid, mid, inner, cover);
            } else {
                icon(c, R.drawable.fp_note, accent, mid, dp(13));
            }
            if (!playing) {
                fill.setColor(0x99000000);
                c.drawCircle(mid, mid, inner, fill);
                icon(c, R.drawable.fp_play, 0xffffffff, mid, dp(13));
            }
            oval.set(mid - outer, mid - outer, mid + outer, mid + outer);
            ring.setColor(border);
            c.drawArc(oval, 0, 360, false, ring);
            ring.setColor(accent);
            c.drawArc(oval, -90, 360 * service.progress(), false, ring);
        }

        private void icon(Canvas c, int id, int tint, float mid, int half) {
            Drawable d = service.getDrawable(id);
            if (d == null) return;
            d = d.mutate();
            d.setTint(tint);
            d.setBounds((int) mid - half, (int) mid - half, (int) mid + half, (int) mid + half);
            d.draw(c);
        }
    }
}
